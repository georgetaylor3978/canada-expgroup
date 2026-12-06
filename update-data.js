/**
 * update-data.js
 * ═══════════════════════════════════════════════════════════════
 *  1. Reads MapDeptGroup.xlsx  (your manual department mapping)
 *  2. Loads expenditure records from EITHER:
 *       a) A local Excel/CSV file (if passed as an argument, e.g.
 *          `node update-data.js ExpData.xlsx`, or dragged onto
 *          update-from-excel.bat)
 *       b) The Open Canada API (default, paginated)
 *  3. Joins them together in memory
 *  4. Writes data.js  (pre-baked, CORS-free, loads via <script>)
 *
 * Usage:
 *   node update-data.js                  (fetches Open Canada API)
 *   node update-data.js ExpData.xlsx     (reads local Excel/CSV)
 * ═══════════════════════════════════════════════════════════════
 */

const XLSX  = require('xlsx');
const fs    = require('fs');
const path  = require('path');
const https = require('https');

const MAP_FILE  = 'MapDeptGroup.xlsx';
const OUTPUT_JS = 'data.js';

// Open Canada API – Public Accounts: Expenditures by Org and SOBJ
const API_BASE = 'https://open.canada.ca/data/api/3/action/datastore_search' +
    '?resource_id=27e54a33-3c39-42a9-8d58-46dd37c527e5';

const PAGE_SIZE = 1000;

// Sentinel for unmapped organizations
const EMPTY_MAP_LABEL = '<EMPTY FIELD - MAP>';

console.log('\n🍁 Canada ExpGroup – Data Builder');
console.log('═'.repeat(45));

// ── Step 1: Load MapDeptGroup.xlsx ──────────────────────────────
const mapPath = path.join(__dirname, MAP_FILE);
if (!fs.existsSync(mapPath)) {
    console.error(`\n❌ Error: "${MAP_FILE}" not found in this folder.`);
    process.exit(1);
}

console.log(`✔  Reading: ${MAP_FILE}`);
const wb      = XLSX.readFile(mapPath);
const ws      = wb.Sheets[wb.SheetNames[0]];
const raw     = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
const headers = (raw[0] || []).map(h => String(h || '').trim());
const colOrg  = headers.indexOf('org_name');
const colDept = headers.indexOf('Dept');

if (colOrg === -1 || colDept === -1) {
    console.error(`\n❌ Error: Expected columns 'org_name' and 'Dept' in ${MAP_FILE}.`);
    console.error(`   Found: ${headers.join(', ')}`);
    process.exit(1);
}

const mapping = {};
for (let i = 1; i < raw.length; i++) {
    const r       = raw[i];
    const orgName = r[colOrg]  ? String(r[colOrg]).trim()  : null;
    const dept    = r[colDept] ? String(r[colDept]).trim() : null;
    if (orgName && dept) mapping[orgName] = dept;
}

const mappedOrgCount  = Object.keys(mapping).length;
const mappedDeptCount = new Set(Object.values(mapping)).size;
console.log(`   → ${mappedOrgCount} orgs → ${mappedDeptCount} dept groups`);

// ── Helpers ─────────────────────────────────────────────────────
function parseFiscalYear(val) {
    if (val === null || val === undefined) return NaN;
    // Handles "2021-22", "FY 2011-2012", 2025, etc.
    const match = String(val).trim().match(/(?:19|20)\d{2}/);
    return match ? parseInt(match[0], 10) : NaN;
}

function parseAmount(val) {
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    const cleaned = String(val || '').replace(/[$,\s]/g, '');
    const num = parseFloat(cleaned);
    return Number.isFinite(num) ? num : 0;
}

function pickField(row, candidates) {
    for (const key of candidates) {
        if (row[key] !== undefined && row[key] !== null && String(row[key]).trim() !== '') {
            return row[key];
        }
    }
    const lowerMap = {};
    for (const k of Object.keys(row)) {
        lowerMap[k.trim().toLowerCase()] = row[k];
    }
    for (const key of candidates) {
        const val = lowerMap[key.toLowerCase()];
        if (val !== undefined && val !== null && String(val).trim() !== '') {
            return val;
        }
    }
    return '';
}

function loadRecordsFromExcel(filePath) {
    const resolved = path.isAbsolute(filePath) ? filePath : path.join(__dirname, filePath);
    if (!fs.existsSync(resolved)) {
        console.error(`\n❌ Error: Data file not found: "${resolved}"`);
        process.exit(1);
    }
    console.log(`\n📊 Reading local data file: ${path.basename(resolved)}`);
    const dataWb = XLSX.readFile(resolved);
    const dataWs = dataWb.Sheets[dataWb.SheetNames[0]];
    const rows   = XLSX.utils.sheet_to_json(dataWs, { defval: '' });
    console.log(`✔  Loaded ${rows.length} rows from "${dataWb.SheetNames[0]}"`);
    return rows.map(row => ({
        fy_ef:        pickField(row, ['fy_ef', 'Fiscal Year', 'FiscalYear', 'Year', 'FY']),
        org_name:     pickField(row, ['org_name', 'Organization', 'Org Name', 'OrgName', 'Org']),
        sobj_en:      pickField(row, ['sobj_en', 'Standard Object', 'SOBJ', 'Expense Type', 'ExpenseType']),
        expenditures: pickField(row, ['expenditures', 'Expenditures', 'Amount', 'Spend', 'Total'])
    }));
}

function httpsGet(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'CanadaExpGroupDashboard/1.0' } }, res => {
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); }
                catch (e) { reject(e); }
            });
        });
        req.setTimeout(30000, () => req.destroy(new Error('Request timed out')));
        req.on('error', reject);
    });
}

async function fetchRecordsFromApi() {
    console.log('\n📡 Fetching ALL records from Open Canada API (paginated)…');

    const allRecords = [];
    let offset = 0;
    let total  = Infinity;

    while (offset < total) {
        const url = `${API_BASE}&limit=${PAGE_SIZE}&offset=${offset}`;
        process.stdout.write(`   Page ${Math.floor(offset / PAGE_SIZE) + 1}: offset=${offset}`);

        let apiData;
        try {
            apiData = await httpsGet(url);
        } catch (e) {
            console.error(`\n❌ API fetch failed at offset ${offset}: ${e.message}`);
            console.error('   Check your internet connection and try again, or pass a local Excel file.');
            process.exit(1);
        }

        if (!apiData.success || !apiData.result) {
            console.error('\n❌ API returned success=false');
            process.exit(1);
        }

        const page = apiData.result;
        if (offset === 0) {
            total = page.total;
            console.log(`\n   Total records reported by API: ${total}`);
        }

        const batch = page.records || [];
        allRecords.push(...batch);
        process.stdout.write(`  → got ${batch.length} (running total: ${allRecords.length})\n`);

        offset += PAGE_SIZE;
        if (batch.length === 0) break;
    }

    console.log(`\n✔  Fetched ${allRecords.length} of ${total} total records`);
    return allRecords;
}

// ── Step 2 & 3: Load, Process & Join ────────────────────────────
(async () => {
    const cliArgs  = process.argv.slice(2).filter(a => a !== '--excel');
    const excelArg = cliArgs[0];

    const allRecords = excelArg
        ? loadRecordsFromExcel(excelArg)
        : await fetchRecordsFromApi();

    console.log('\n⚙️   Processing and joining data…');

    const years      = [];   // unique year integers
    const parents    = [];   // dept groups
    const children   = [];   // org_names
    const slicerCats = [];   // sobj_en values
    const data       = [];   // compressed rows: [yIdx, pIdx, cIdx, sIdx, amount]
    const unmapped   = new Set();

    function getIndex(arr, val) {
        let idx = arr.indexOf(val);
        if (idx === -1) { idx = arr.length; arr.push(val); }
        return idx;
    }

    for (const r of allRecords) {
        const year = parseFiscalYear(r.fy_ef);
        if (isNaN(year)) continue;

        const orgName = String(r.org_name || '').trim();
        const sobject = String(r.sobj_en  || '').trim();
        if (!orgName || !sobject) continue;

        const amount = parseAmount(r.expenditures);
        if (amount === 0) continue; // skip zero-value rows

        // Join: look up Dept group
        let dept;
        if (mapping[orgName]) {
            dept = mapping[orgName];
        } else {
            dept = EMPTY_MAP_LABEL;
            unmapped.add(orgName);
        }

        const yIdx = getIndex(years,      year);
        const pIdx = getIndex(parents,    dept);
        const cIdx = getIndex(children,   orgName);
        const sIdx = getIndex(slicerCats, sobject);

        data.push([yIdx, pIdx, cIdx, sIdx, amount]);
    }

    // Safety guard: never overwrite data.js with an empty build
    if (data.length === 0 || years.length === 0) {
        console.error('\n❌ Error: 0 valid data rows were produced from ' + allRecords.length + ' input records.');
        console.error('   Refusing to overwrite data.js so the dashboard stays intact.');
        if (allRecords.length > 0) {
            console.error('   Sample input record keys:', Object.keys(allRecords[0]).join(', '));
        }
        process.exit(1);
    }

    // Sort years ascending
    const yearOrder   = years.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
    const yearRemap   = {};
    const sortedYears = [];
    yearOrder.forEach(({ y, i }, newIdx) => {
        yearRemap[i] = newIdx;
        sortedYears.push(y);
    });
    for (let j = 0; j < data.length; j++) {
        data[j][0] = yearRemap[data[j][0]];
    }

    // Sort SOBJ categories alphabetically and remap indices
    const slicerOrder = slicerCats
        .map((s, i) => ({ name: s, oldIdx: i }))
        .sort((a, b) => a.name.localeCompare(b.name));
    const slicerRemap   = {};
    const sortedSlicers = [];
    slicerOrder.forEach(({ name, oldIdx }, newIdx) => {
        slicerRemap[oldIdx] = newIdx;
        sortedSlicers.push(name);
    });
    for (let j = 0; j < data.length; j++) {
        data[j][3] = slicerRemap[data[j][3]];
    }

    const output = {
        years:      sortedYears,
        parents,
        children,
        slicerCats: sortedSlicers,
        data,
        meta: {
            generatedAt:   new Date().toISOString(),
            source:        excelArg ? `excel:${path.basename(excelArg)}` : 'open-canada-api',
            totalRecords:  allRecords.length,
            processedRows: data.length,
            unmappedOrgs:  Array.from(unmapped).sort()
        }
    };

    // ── Step 4: Write data.js ───────────────────────────────────
    const json     = JSON.stringify(output);
    const jsOutput = '/* Auto-generated by update-data.js – do not edit manually */\n' +
                     'var DASHBOARD_DATA = ' + json + ';\n';
    const outPath  = path.join(__dirname, OUTPUT_JS);
    fs.writeFileSync(outPath, jsOutput);

    const sizeMB        = (Buffer.byteLength(jsOutput) / 1024 / 1024).toFixed(2);
    const unmappedCount = unmapped.size;

    console.log(`\n✅ Generated: ${OUTPUT_JS}`);
    console.log(`   ${data.length} data points`);
    console.log(`   ${sortedYears.length} years (${sortedYears[0]}–${sortedYears[sortedYears.length - 1]})  |  ${parents.length} dept groups  |  ${children.length} orgs  |  ${sortedSlicers.length} SOBJ types`);
    console.log(`   File size: ${sizeMB} MB`);

    if (unmappedCount > 0) {
        console.log(`\n⚠️   ${unmappedCount} organizations are NOT in MapDeptGroup.xlsx:`);
        unmapped.forEach(o => console.log(`     - ${o}`));
        console.log(`   → They will appear as "${EMPTY_MAP_LABEL}" in the dashboard.`);
        console.log(`   → Add them to MapDeptGroup.xlsx and re-run this script.`);
    } else {
        console.log(`\n🎉 All organizations are mapped – no missing entries!`);
    }

    console.log('\n🚀 Run "update.bat" to push to GitHub.\n');
})();