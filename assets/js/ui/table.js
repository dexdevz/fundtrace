/**
 * Data table used by every tabular view.
 *
 * Columns declare how to read, render and sort a field; the component owns
 * search, sort, pagination, CSV export and the mobile card layout. On narrow
 * screens rows collapse into labelled cards via the `data-label` attribute,
 * which is why every cell writes its column label even on desktop.
 */

import { clear, downloadCsv, el, icon } from '../dom.js';
import { escapeHtml } from '../format.js';

const PAGE_SIZE = 50;

export function dataTable({
  rows,
  columns,
  search = true,
  searchKeys,
  pageSize = PAGE_SIZE,
  initialSort,
  onRowClick,
  selectedKey,
  rowKey = (row) => row.address,
  exportName = 'fundtrace-export.csv',
  emptyMessage = 'Nothing to show for this scan.',
  toolbarExtra,
}) {
  const container = el('div', { class: 'tablewrap' });

  if (!rows.length) {
    container.append(
      el('div', { class: 'empty', html: `${icon('empty', 26)}<p>${escapeHtml(emptyMessage)}</p>` })
    );
    return container;
  }

  const view = {
    query: '',
    sortKey: initialSort?.key || null,
    sortDir: initialSort?.dir || 'desc',
    page: 0,
    selected: selectedKey || null,
  };

  const tools = el('div', { class: 'tabletools' });
  if (search) {
    const input = el('input', {
      type: 'search',
      placeholder: 'Filter rows (address, tag, cluster)...',
      'aria-label': 'Filter table rows',
    });
    input.addEventListener('input', () => {
      view.query = input.value.trim().toLowerCase();
      view.page = 0;
      render();
    });
    tools.append(input);
  }
  if (toolbarExtra) tools.append(toolbarExtra);
  tools.append(
    el(
      'button',
      {
        class: 'btn btn--sm',
        type: 'button',
        onClick: () => downloadCsv(exportName, exportRows()),
        title: 'Download the filtered rows as CSV',
      },
      [rawHtml(icon('download', 14)), ' CSV']
    )
  );

  const scroll = el('div', { class: 'tablescroll' });
  const table = el('table', { class: 'data' });
  const thead = el('thead');
  const tbody = el('tbody');
  table.append(thead, tbody);
  scroll.append(table);

  const foot = el('div', { class: 'tablefoot' });

  container.append(tools, scroll, foot);

  function searchable(row) {
    const keys = searchKeys || columns.map((column) => column.key);
    return keys
      .map((key) => {
        const value = row[key];
        if (Array.isArray(value)) return value.map((v) => (v?.id ? v.id : v)).join(' ');
        if (value && typeof value === 'object') return JSON.stringify(value);
        return value;
      })
      .join(' ')
      .toLowerCase();
  }

  function filtered() {
    let out = rows;
    if (view.query) out = out.filter((row) => searchable(row).includes(view.query));
    if (view.sortKey) {
      const column = columns.find((c) => c.key === view.sortKey);
      const read = column?.sortValue || ((row) => row[view.sortKey]);
      const factor = view.sortDir === 'asc' ? 1 : -1;
      out = [...out].sort((a, b) => {
        const av = read(a);
        const bv = read(b);
        if (av === bv) return 0;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * factor;
        return String(av).localeCompare(String(bv)) * factor;
      });
    }
    return out;
  }

  function exportRows() {
    return filtered().map((row) => {
      const out = {};
      for (const column of columns) {
        out[column.label] = column.exportValue
          ? column.exportValue(row)
          : column.sortValue
            ? column.sortValue(row)
            : row[column.key];
      }
      return out;
    });
  }

  function renderHead() {
    clear(thead);
    const tr = el('tr');
    for (const column of columns) {
      const sortable = column.sortable !== false;
      const th = el('th', {
        class: column.numeric ? 'num' : '',
        scope: 'col',
        'data-sortable': String(sortable),
        title: column.help || '',
        'aria-sort':
          view.sortKey === column.key
            ? view.sortDir === 'asc'
              ? 'ascending'
              : 'descending'
            : 'none',
        html: `${escapeHtml(column.label)}${sortable ? '<span class="sortcue">&#9662;</span>' : ''}`,
      });
      if (sortable) {
        th.addEventListener('click', () => {
          if (view.sortKey === column.key) {
            view.sortDir = view.sortDir === 'asc' ? 'desc' : 'asc';
          } else {
            view.sortKey = column.key;
            view.sortDir = column.defaultDir || 'desc';
          }
          view.page = 0;
          render();
        });
      }
      tr.append(th);
    }
    thead.append(tr);
  }

  function renderBody(list) {
    clear(tbody);
    const start = view.page * pageSize;
    const slice = list.slice(start, start + pageSize);

    if (!slice.length) {
      tbody.append(
        el('tr', {}, [
          el('td', {
            colspan: String(columns.length),
            class: 'muted',
            style: 'padding:1.5rem;text-align:center',
            text: 'No rows match this filter.',
          }),
        ])
      );
      return;
    }

    for (const row of slice) {
      const key = rowKey(row);
      const tr = el('tr', {
        dataset: { key: key || '' },
        'data-clickable': onRowClick ? 'true' : 'false',
        class: view.selected && view.selected === key ? 'is-selected' : '',
      });
      columns.forEach((column, index) => {
        const td = el('td', {
          class: column.numeric ? 'num' : '',
          'data-label': column.label,
          'data-primary': index === 0 ? 'true' : null,
        });
        const content = column.render ? column.render(row) : row[column.key];
        if (content === null || content === undefined) td.textContent = '-';
        else if (content.nodeType) td.append(content);
        else td.innerHTML = String(content);
        tr.append(td);
      });
      if (onRowClick) {
        tr.addEventListener('click', (event) => {
          if (event.target.closest('a,button')) return;
          view.selected = key;
          render();
          onRowClick(row);
        });
      }
      tbody.append(tr);
    }
  }

  function renderFoot(list) {
    clear(foot);
    const pages = Math.max(1, Math.ceil(list.length / pageSize));
    foot.append(
      el('span', {
        text: `${list.length.toLocaleString()} of ${rows.length.toLocaleString()} rows`,
      })
    );
    if (pages > 1) {
      foot.append(el('span', { class: 'spacer', style: 'flex:1' }));
      foot.append(
        el('button', {
          class: 'btn btn--sm btn--ghost',
          type: 'button',
          disabled: view.page === 0,
          text: 'Prev',
          onClick: () => {
            view.page = Math.max(0, view.page - 1);
            render();
            scroll.scrollTop = 0;
          },
        }),
        el('span', { text: `Page ${view.page + 1} / ${pages}`, class: 'num' }),
        el('button', {
          class: 'btn btn--sm btn--ghost',
          type: 'button',
          disabled: view.page >= pages - 1,
          text: 'Next',
          onClick: () => {
            view.page = Math.min(pages - 1, view.page + 1);
            render();
            scroll.scrollTop = 0;
          },
        })
      );
    }
  }

  function render() {
    const list = filtered();
    renderHead();
    renderBody(list);
    renderFoot(list);
  }

  render();

  container.selectRow = (key) => {
    view.selected = key;
    render();
  };

  return container;
}

/** Wrap a trusted HTML string so it can be passed as an `el` child. */
function rawHtml(html) {
  const span = document.createElement('span');
  span.innerHTML = html;
  span.style.display = 'contents';
  return span;
}
