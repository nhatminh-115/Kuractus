(() => {
  'use strict';

  function tableFor(id) {
    const table = document.getElementById(id);
    return table instanceof HTMLTableElement ? table : null;
  }

  for (const input of document.querySelectorAll('input[data-filter]')) {
    const table = tableFor(input.dataset.filter);
    if (!table) continue;
    input.addEventListener('input', () => {
      const query = input.value.toLocaleLowerCase();
      for (const body of table.tBodies) {
        for (const row of body.rows) {
          row.hidden = !row.textContent.toLocaleLowerCase().includes(query);
        }
      }
    });
  }

  for (const button of document.querySelectorAll('button[data-sort][data-column]')) {
    const table = tableFor(button.dataset.sort);
    const column = Number(button.dataset.column);
    if (!table || !Number.isInteger(column) || column < 0 || column > 40) continue;
    let ascending = true;
    button.addEventListener('click', () => {
      const value = row => (row.cells[column]?.textContent ?? '').trim();
      for (const body of table.tBodies) {
        const rows = Array.from(body.rows);
        rows.sort((a, b) => value(a).localeCompare(value(b), undefined, { numeric: true }) * (ascending ? 1 : -1));
        body.append(...rows);
      }
      const heading = table.tHead?.rows[0]?.cells[column];
      if (heading) {
        table.querySelectorAll('th[aria-sort]').forEach(cell => cell.removeAttribute('aria-sort'));
        heading.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
      }
      ascending = !ascending;
    });
  }

  const operations = new Map([
    ['sum', (a, b) => a + b],
    ['difference', (a, b) => a - b],
    ['product', (a, b) => a * b],
    ['ratio', (a, b) => b === 0 ? NaN : a / b],
  ]);
  for (const output of document.querySelectorAll('output[data-operands][data-operation]')) {
    const ids = output.dataset.operands.trim().split(/\s+/);
    const operation = operations.get(output.dataset.operation);
    const inputs = ids.map(id => document.getElementById(id));
    if (!operation || inputs.length !== 2 || !inputs.every(input => input instanceof HTMLInputElement)) continue;
    const recalculate = () => {
      const values = inputs.map(input => input.valueAsNumber);
      const result = operation(...values);
      output.textContent = Number.isFinite(result) ? new Intl.NumberFormat(undefined, { maximumSignificantDigits: 10 }).format(result) : '—';
    };
    inputs.forEach(input => input.addEventListener('input', recalculate));
    recalculate();
  }
})();
