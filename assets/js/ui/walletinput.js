/**
 * Multi-wallet input: row-by-row entry, bulk paste and CSV upload, all feeding
 * one ordered, de-duplicated list.
 *
 * Rows are the source of truth - the paste box and the CSV upload both merge
 * into them - so whatever a user got in through any route stays editable and
 * removable one address at a time.
 */

import { $, clear, el, icon } from '../dom.js';
import {
  isAddress,
  mergeWallets,
  normalizeAddress,
  parseWalletCsv,
  parseWalletList,
  summarizeWallets,
} from '../walletlist.js';

export const MAX_WALLETS = 50;
const MIN_ROWS = 3;

export function createWalletInput({ onChange, onSubmit, onMessage, family = 'evm' } = {}) {
  const box = $('#walletBox');
  const rowsHost = $('#walletRows');
  const countNode = $('#walletCount');
  const limitNode = $('#walletLimit');
  const bulk = $('#walletBulk');
  const bulkHint = $('#walletBulkHint');
  const csvInput = $('#walletCsv');

  // Raw row text, not normalized addresses: a half-typed row must survive a
  // re-render, and a typo has to stay visible so it can be corrected.
  let rows = Array.from({ length: MIN_ROWS }, () => '');
  // Which address shape counts as valid; the chain picker moves it.
  let addressFamily = family;

  limitNode.textContent = `Up to ${MAX_WALLETS} wallets per scan`;

  function addresses() {
    return summarizeWallets(rows, addressFamily).valid;
  }

  function stateOf(index) {
    const value = normalizeAddress(rows[index], addressFamily);
    if (!value) return 'empty';
    if (!isAddress(value, addressFamily)) return 'invalid';
    const firstIndex = rows.findIndex((row) => normalizeAddress(row, addressFamily) === value);
    return firstIndex === index ? 'valid' : 'duplicate';
  }

  const STATUS = {
    empty: '',
    invalid: 'Not an address',
    duplicate: 'Duplicate',
    valid: 'OK',
  };

  function syncRow(row, index) {
    const state = stateOf(index);
    row.dataset.state = state;
    row.querySelector('.walletrow__status').textContent = STATUS[state];
  }

  function syncAll() {
    [...rowsHost.children].forEach((row, index) => syncRow(row, index));
    const summary = summarizeWallets(rows, addressFamily);
    const parts = [];
    if (summary.valid.length) {
      parts.push(`${summary.valid.length} wallet${summary.valid.length === 1 ? '' : 's'} ready`);
    }
    if (summary.invalid.length) parts.push(`${summary.invalid.length} invalid`);
    if (summary.duplicates.length) parts.push(`${summary.duplicates.length} duplicate`);
    countNode.textContent = parts.length
      ? `${parts.join(' - ')}${summary.valid.length < 2 ? ' - add at least two to find relationships' : ''}`
      : 'No wallets added yet - add at least two.';
    onChange?.(summary);
  }

  function render({ focusIndex = null } = {}) {
    clear(rowsHost);
    rows.forEach((value, index) => {
      const input = el('input', {
        type: 'text',
        value,
        spellcheck: 'false',
        autocomplete: 'off',
        autocapitalize: 'off',
        autocorrect: 'off',
        'aria-label': `Wallet address ${index + 1}`,
        placeholder: addressFamily === 'svm' ? 'Base58 account address' : '0x...',
      });
      input.addEventListener('input', () => {
        rows[index] = input.value;
        syncAll();
      });
      input.addEventListener('paste', (event) => {
        const text = event.clipboardData?.getData('text') || '';
        const parsed = parseWalletList(text, addressFamily);
        // A multi-address paste fills the list instead of stuffing one row.
        if (parsed.addresses.length <= 1) return;
        event.preventDefault();
        rows[index] = parsed.addresses[0];
        addAddresses(parsed.addresses.slice(1), { source: 'paste' });
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (index === rows.length - 1 && normalizeAddress(input.value, addressFamily)) addRow();
          else if (addresses().length >= 2) onSubmit?.();
        }
        if (event.key === 'Backspace' && !input.value && rows.length > 1) {
          event.preventDefault();
          removeRow(index, { focusIndex: Math.max(0, index - 1) });
        }
      });

      const row = el('div', { class: 'walletrow', role: 'listitem' }, [
        el('span', { class: 'walletrow__index', text: String(index + 1).padStart(2, '0') }),
        input,
        el('span', { class: 'walletrow__status' }),
        el('button', {
          class: 'walletrow__remove',
          type: 'button',
          title: 'Remove this wallet',
          'aria-label': `Remove wallet ${index + 1}`,
          html: icon('close', 13),
          onClick: () => removeRow(index),
        }),
      ]);
      rowsHost.append(row);
    });

    syncAll();

    if (focusIndex !== null) {
      const input = rowsHost.children[focusIndex]?.querySelector('input');
      input?.focus();
    }
  }

  function addRow() {
    rows.push('');
    render({ focusIndex: rows.length - 1 });
  }

  function removeRow(index, { focusIndex = null } = {}) {
    rows.splice(index, 1);
    if (!rows.length) rows = [''];
    render({ focusIndex });
  }

  /** Merge a parsed batch into the rows, filling blanks before appending. */
  function addAddresses(incoming, { source = 'list', skipped = 0 } = {}) {
    const current = rows.map((value) => normalizeAddress(value, addressFamily)).filter(Boolean);
    const merged = mergeWallets(current, incoming, { limit: MAX_WALLETS, family: addressFamily });
    const blanks = Math.max(0, MIN_ROWS - merged.list.length);
    rows = [...merged.list, ...Array.from({ length: blanks }, () => '')];
    render();

    const parts = [];
    parts.push(`${merged.added} wallet${merged.added === 1 ? '' : 's'} added`);
    if (merged.duplicates) parts.push(`${merged.duplicates} already in the list`);
    if (merged.dropped) parts.push(`${merged.dropped} over the ${MAX_WALLETS}-wallet limit`);
    if (skipped) parts.push(`${skipped} non-address value${skipped === 1 ? '' : 's'} ignored`);
    if (!incoming.length) parts.length = 0;

    const message = incoming.length
      ? parts.join(' - ')
      : source === 'csv'
        ? 'No wallet addresses were found in that file.'
        : 'No wallet addresses were found in that text.';
    bulkHint.textContent = message;
    onMessage?.(message);
    return merged;
  }

  function readCsv(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      const parsed = parseWalletCsv(String(reader.result || ''), addressFamily);
      addAddresses(parsed.addresses, { source: 'csv', skipped: parsed.skipped });
    });
    reader.addEventListener('error', () => {
      const message = 'That file could not be read.';
      bulkHint.textContent = message;
      onMessage?.(message);
    });
    reader.readAsText(file);
  }

  $('#walletAddRow').addEventListener('click', () => addRow());
  $('#walletClear').addEventListener('click', () => {
    rows = Array.from({ length: MIN_ROWS }, () => '');
    bulk.value = '';
    bulkHint.textContent = 'Cleared.';
    render({ focusIndex: 0 });
  });
  $('#walletBulkAdd').addEventListener('click', () => {
    const parsed = parseWalletList(bulk.value, addressFamily);
    addAddresses(parsed.addresses, { source: 'list', skipped: parsed.invalid.length });
    if (parsed.addresses.length) bulk.value = '';
  });
  bulk.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      $('#walletBulkAdd').click();
    }
  });
  $('#walletCsvButton').addEventListener('click', () => csvInput.click());
  csvInput.addEventListener('change', () => {
    readCsv(csvInput.files?.[0]);
    // Reset so re-uploading the same file fires change again.
    csvInput.value = '';
  });

  for (const type of ['dragenter', 'dragover']) {
    box.addEventListener(type, (event) => {
      event.preventDefault();
      box.classList.add('is-dropping');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    box.addEventListener(type, () => box.classList.remove('is-dropping'));
  }
  box.addEventListener('drop', (event) => {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (file) return readCsv(file);
    const text = event.dataTransfer?.getData('text') || '';
    if (text) addAddresses(parseWalletList(text, addressFamily).addresses);
  });

  render();

  return {
    addresses,
    setVisible(visible) {
      box.hidden = !visible;
    },
    /** Switching chains re-validates every row against the new address shape. */
    setFamily(next) {
      if (next === addressFamily) return;
      addressFamily = next;
      render();
    },
    set(list) {
      rows = list.length ? [...list] : Array.from({ length: MIN_ROWS }, () => '');
      render();
    },
    focus() {
      rowsHost.querySelector('input')?.focus();
    },
  };
}
