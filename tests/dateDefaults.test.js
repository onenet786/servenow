const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../js/financial_helpers.js'), 'utf8');

function load(boxes) {
    const context = vm.createContext({ document: { getElementById: (id) => boxes[id] || null, addEventListener() {} }, window: {}, console, Date });
    vm.runInContext(source, context);
    return context;
}
const box = (value = '') => ({ value, dataset: {} });

test('today is the local day, also just after midnight', () => {
    const { localDateYmd } = load({});
    assert.equal(localDateYmd(new Date(2026, 11, 7, 0, 5)), '2026-12-07');
    assert.equal(localDateYmd(new Date(2026, 0, 31, 23, 59)), '2026-01-31');
});

test('an empty date box gets the default, and a page left open overnight moves to the new day', () => {
    const boxes = { d: box() };
    const { setDefaultDate } = load(boxes);
    setDefaultDate('d', '2026-12-17');
    assert.equal(boxes.d.value, '2026-12-17');
    setDefaultDate('d', '2026-12-18');
    assert.equal(boxes.d.value, '2026-12-18');
    setDefaultDate('missing', '2026-12-18');
});

test('a date the user chose or cleared is kept', () => {
    const boxes = { chosen: box('2026-12-01'), cleared: box() };
    const { setDefaultDate } = load(boxes);
    setDefaultDate('chosen', '2026-12-17');
    assert.equal(boxes.chosen.value, '2026-12-01');
    setDefaultDate('cleared', '2026-12-17');
    boxes.cleared.value = '';
    setDefaultDate('cleared', '2026-12-17');
    assert.equal(boxes.cleared.value, '');
});
