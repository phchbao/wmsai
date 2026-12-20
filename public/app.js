// WMS mini web screens. Plain ES module, no build step. All text goes in through text nodes (never innerHTML).
import { claimAutoTour, helpButton, startTour } from './tour.js';

const TOKEN_KEY = 'wms.token';
const main = document.getElementById('main');
const sidebar = document.getElementById('sidebar');
const nav = document.getElementById('nav');
const who = document.getElementById('who');
const draftCount = document.getElementById('draft-count');

const DOC_TYPES = { RECEIPT: 'Nhập kho', ISSUE: 'Xuất kho', TRANSFER: 'Chuyển kho', ADJUSTMENT: 'Điều chỉnh kiểm kê', SCRAP: 'Huỷ hàng' };
const STATUSES = { DRAFT: 'Chờ duyệt', DONE: 'Đã ghi sổ', CANCELLED: 'Đã huỷ' };
const ERRORS = {
  PERIOD_CLOSED: 'Kỳ kho đã khoá',
  EXPIRED_LOT: 'Lot đã hết hạn',
  NEGATIVE_STOCK: 'Không đủ tồn',
  INVALID_STATE: 'Phiếu không còn ở trạng thái chờ duyệt',
  FORBIDDEN: 'Không có quyền',
  NOT_FOUND: 'Không tìm thấy',
  INVALID_INPUT: 'Dữ liệu không hợp lệ',
};

let me = null;
let renderId = 0;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : String(c))));
  return node;
}

const fmtQty = (n) => Number(n).toLocaleString('vi-VN', { maximumFractionDigits: 3 });
const badge = (text, cls = '') => el('span', { class: `badge ${cls}` }, text);
const docLink = (docNo) => el('a', { href: `#/doc/${encodeURIComponent(docNo)}` }, docNo);
const lotLink = (lotNo, itemCode) => el('a', { href: `#/trace/${encodeURIComponent(lotNo)}?item=${encodeURIComponent(itemCode)}` }, lotNo);

async function api(path, method = 'GET', upload) {
  const res = await apiFetch(path, method, upload);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`${ERRORS[body.error] ?? body.error ?? `Lỗi ${res.status}`}: ${body.message ?? ''}`), { details: body.details });
  return body;
}

async function apiFetch(path, method = 'GET', body) {
  const headers = { authorization: `Bearer ${sessionStorage.getItem(TOKEN_KEY)}` };
  if (body) headers['content-type'] = 'application/octet-stream';
  const res = await fetch(`/api/${path}`, { method, headers, body });
  if (res.status === 401) {
    logout();
    throw new Error('Token không hợp lệ, đã hết hạn hoặc đã bị thu hồi.');
  }
  return res;
}

function table(columns, rows, rowClass) {
  if (rows.length === 0) return el('div', { class: 'panel empty' }, 'Không có dữ liệu.');
  return el(
    'table',
    {},
    el('thead', {}, el('tr', {}, columns.map((c) => el('th', { class: c.num ? 'num' : '' }, c.label)))),
    el('tbody', {}, rows.map((r) => el('tr', { class: rowClass?.(r) }, columns.map((c) => el('td', { class: c.num ? 'num' : '' }, c.value(r)))))),
  );
}

function filters(fields, onSubmit) {
  const form = el('form', { class: 'filters' }, fields, el('button', { class: 'primary', type: 'submit' }, 'Xem'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    onSubmit(Object.fromEntries(new FormData(form)));
  });
  return form;
}

const message = (text, kind = 'error') => el('div', { class: `msg ${kind}` }, text);

function show(...nodes) {
  main.replaceChildren(...nodes);
}

function kpi({ label, value, hint, href, tone = '' }) {
  return el('a', { class: `kpi ${tone}`, href }, el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), el('div', { class: 'hint' }, hint));
}

function card(title, link, body) {
  return el('section', { class: 'card' }, el('div', { class: 'card-head' }, el('h2', {}, title), el('a', { href: link.href }, link.text)), body);
}

async function dashboardPage() {
  const [stock, expiring, belowMin, drafts] = await Promise.all([api('stock'), api('expiring?days=30'), api('below-min'), api('documents?status=DRAFT')]);
  const expired = expiring.filter((r) => r.expired);
  const soon = expiring.filter((r) => !r.expired);
  return [
    el('div', { class: 'page-head' }, el('h1', {}, 'Tổng quan'), el('span', { class: 'muted' }, `Số liệu ngày ${me.today}`)),
    el(
      'div',
      { class: 'kpis' },
      kpi({ label: 'Phiếu chờ duyệt', value: drafts.length, hint: drafts.length ? 'Cần thủ kho duyệt để ghi sổ' : 'Không có phiếu nào đang chờ', href: '#/docs?status=DRAFT', tone: drafts.length ? 'warn' : 'ok' }),
      kpi({ label: 'Lot đã hết hạn còn tồn', value: expired.length, hint: expired.length ? 'Nên lập phiếu huỷ hàng' : 'Không có', href: '#/expiring?days=30', tone: expired.length ? 'bad' : 'ok' }),
      kpi({ label: 'Lot hết hạn trong 30 ngày', value: soon.length, hint: 'Ưu tiên xuất trước (FEFO)', href: '#/expiring?days=30', tone: soon.length ? 'warn' : 'ok' }),
      kpi({ label: 'Mặt hàng dưới tồn tối thiểu', value: belowMin.length, hint: `${stock.totals.length} mặt hàng đang có tồn`, href: '#/below-min', tone: belowMin.length ? 'warn' : 'ok' }),
    ),
    el(
      'div',
      { class: 'cards' },
      card(
        'Phiếu chờ duyệt',
        { href: '#/docs?status=DRAFT', text: 'Xem tất cả' },
        table(
          [
            { label: 'Số phiếu', value: (r) => docLink(r.doc_no) },
            { label: 'Loại', value: (r) => DOC_TYPES[r.doc_type] ?? r.doc_type },
            { label: 'Ngày', value: (r) => r.doc_date },
          ],
          drafts.slice(0, 5),
        ),
      ),
      card(
        'Hạn dùng cần chú ý (30 ngày)',
        { href: '#/expiring?days=30', text: 'Xem tất cả' },
        table(
          [
            { label: 'Lot', value: (r) => lotLink(r.lot_no, r.item_code) },
            { label: 'Mã hàng', value: (r) => r.item_code },
            { label: 'Còn', value: (r) => (r.expired ? badge(`Quá hạn ${-r.days_left} ngày`, 'bad') : badge(`${r.days_left} ngày`, r.days_left <= 14 ? 'warn' : '')) },
            { label: 'Số lượng', num: true, value: (r) => `${fmtQty(r.qty)} ${r.uom}` },
          ],
          expiring.slice(0, 5),
          (r) => (r.expired ? 'expired' : ''),
        ),
      ),
      card(
        'Cần đặt thêm',
        { href: '#/below-min', text: 'Xem tất cả' },
        table(
          [
            { label: 'Mã hàng', value: (r) => r.item_code },
            { label: 'Tồn / tối thiểu', num: true, value: (r) => `${fmtQty(r.on_hand)} / ${fmtQty(r.min_qty)}` },
            { label: 'Gợi ý đặt', num: true, value: (r) => `${fmtQty(r.suggested_order_qty)} ${r.uom}` },
          ],
          belowMin.slice(0, 5),
        ),
      ),
    ),
  ];
}

async function stockPage(params) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  const data = await api(`stock?${q}`);
  const form = filters(
    [
      el('label', {}, 'Mã hàng', el('input', { name: 'item', value: params.item ?? '', placeholder: 'VD: HC-A' })),
      el('label', {}, 'Vị trí', el('input', { name: 'location', value: params.location ?? '', placeholder: 'VD: WH-RM' })),
      el('label', {}, 'Lot', el('input', { name: 'lot', value: params.lot ?? '' })),
    ],
    (v) => (location.hash = `#/stock?${new URLSearchParams(Object.entries(v).filter(([, x]) => x))}`),
  );
  return [
    el('h1', {}, 'Tồn kho'),
    form,
    el('h2', {}, 'Tổng theo mặt hàng'),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Tổng tồn', num: true, value: (r) => fmtQty(r.total_qty) },
        { label: 'Dùng được (chưa hết hạn)', num: true, value: (r) => fmtQty(r.usable_qty) },
        { label: 'ĐVT', value: (r) => r.uom },
      ],
      data.totals,
    ),
    el('h2', {}, 'Chi tiết theo lot / vị trí'),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Tên hàng', value: (r) => r.item_name },
        { label: 'Vị trí', value: (r) => r.location_code },
        { label: 'Lot', value: (r) => lotLink(r.lot_no, r.item_code) },
        { label: 'Hạn dùng', value: (r) => [r.exp_date ?? '—', ' ', r.expired && badge('Hết hạn', 'bad')] },
        { label: 'Số lượng', num: true, value: (r) => `${fmtQty(r.qty)} ${r.uom}` },
      ],
      data.rows,
      (r) => (r.expired ? 'expired' : ''),
    ),
  ];
}

async function expiringPage(params) {
  const days = params.days ?? '30';
  const rows = await api(`expiring?days=${encodeURIComponent(days)}`);
  const select = el('select', { name: 'days' }, ['7', '30', '60', '90', '180'].map((d) => el('option', { value: d, selected: d === days }, `${d} ngày`)));
  return [
    el('h1', {}, 'Lot sắp hết hạn'),
    filters([el('label', {}, 'Trong vòng', select)], (v) => (location.hash = `#/expiring?days=${v.days}`)),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Tên hàng', value: (r) => r.item_name },
        { label: 'Lot', value: (r) => lotLink(r.lot_no, r.item_code) },
        { label: 'Vị trí', value: (r) => r.location_code },
        { label: 'Hạn dùng', value: (r) => r.exp_date },
        { label: 'Còn', value: (r) => (r.expired ? badge(`Quá hạn ${-r.days_left} ngày`, 'bad') : badge(`${r.days_left} ngày`, r.days_left <= 14 ? 'warn' : '')) },
        { label: 'Số lượng', num: true, value: (r) => `${fmtQty(r.qty)} ${r.uom}` },
      ],
      rows,
      (r) => (r.expired ? 'expired' : ''),
    ),
  ];
}

async function belowMinPage() {
  const rows = await api('below-min');
  return [
    el('h1', {}, 'Mặt hàng dưới tồn tối thiểu'),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Tên hàng', value: (r) => r.item_name },
        { label: 'Tồn hiện tại', num: true, value: (r) => fmtQty(r.on_hand) },
        { label: 'Tối thiểu', num: true, value: (r) => fmtQty(r.min_qty) },
        { label: 'Tối đa', num: true, value: (r) => (r.max_qty == null ? '—' : fmtQty(r.max_qty)) },
        { label: 'Gợi ý đặt thêm', num: true, value: (r) => `${fmtQty(r.suggested_order_qty)} ${r.uom}` },
      ],
      rows,
    ),
  ];
}

async function docsPage(params) {
  const status = params.status ?? 'DRAFT';
  const rows = await api(`documents?status=${encodeURIComponent(status)}`);
  const options = [['DRAFT', 'Chờ duyệt'], ['DONE', 'Đã ghi sổ'], ['CANCELLED', 'Đã huỷ'], ['', 'Tất cả']];
  const select = el('select', { name: 'status' }, options.map(([v, t]) => el('option', { value: v, selected: v === status }, t)));
  return [
    el('h1', {}, 'Phiếu kho'),
    filters([el('label', {}, 'Trạng thái', select)], (v) => (location.hash = `#/docs?status=${v.status}`)),
    table(
      [
        { label: 'Số phiếu', value: (r) => docLink(r.doc_no) },
        { label: 'Loại', value: (r) => DOC_TYPES[r.doc_type] ?? r.doc_type },
        { label: 'Ngày', value: (r) => r.doc_date },
        { label: 'Trạng thái', value: (r) => badge(STATUSES[r.status] ?? r.status, r.status) },
        { label: 'Lý do', value: (r) => r.reason ?? '' },
      ],
      rows,
    ),
  ];
}

async function docPage(_params, docNo) {
  const doc = await api(`documents/${encodeURIComponent(docNo)}`);
  const canDecide = doc.status === 'DRAFT' && me.role === 'STOREKEEPER';
  return [
    el('p', {}, el('a', { href: '#/docs' }, '← Danh sách phiếu')),
    el('h1', {}, `${DOC_TYPES[doc.doc_type] ?? doc.doc_type} ${doc.doc_no} `, badge(STATUSES[doc.status] ?? doc.status, doc.status)),
    el(
      'div',
      { class: 'panel' },
      el(
        'dl',
        { class: 'kv' },
        el('dt', {}, 'Ngày chứng từ'), el('dd', {}, doc.doc_date),
        el('dt', {}, 'Lý do'), el('dd', {}, doc.reason ?? '—'),
        el('dt', {}, 'Người tạo'), el('dd', {}, doc.created_by),
        el('dt', {}, 'Người duyệt'), el('dd', {}, doc.confirmed_by ?? '—'),
      ),
      canDecide && el('div', { class: 'actions' }, decideButton(doc, 'confirm'), decideButton(doc, 'cancel')),
      doc.status === 'DRAFT' && !canDecide && el('p', { class: 'muted' }, 'Chỉ thủ kho (STOREKEEPER) mới duyệt hoặc huỷ được phiếu này.'),
    ),
    el('h2', {}, 'Dòng phiếu'),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Lot', value: (r) => lotLink(r.lot_no, r.item_code) },
        { label: 'Từ', value: (r) => r.from_location },
        { label: 'Đến', value: (r) => r.to_location },
        { label: 'Số lượng', num: true, value: (r) => fmtQty(r.qty) },
      ],
      doc.lines,
    ),
  ];
}

const DECISIONS = {
  confirm: { label: 'Duyệt & ghi sổ', cls: 'primary', question: (no) => `Ghi sổ phiếu ${no}? Tồn kho sẽ thay đổi ngay.` },
  cancel: { label: 'Huỷ phiếu', cls: 'danger', question: (no) => `Huỷ phiếu ${no}?` },
};

function decideButton(doc, action) {
  const { label, cls, question } = DECISIONS[action];
  return el('button', {
    class: cls,
    onclick: async (e) => {
      if (!confirm(question(doc.doc_no))) return;
      e.target.disabled = true;
      try {
        await api(`documents/${encodeURIComponent(doc.doc_no)}/${action}`, 'POST');
        await render(message(action === 'confirm' ? `Đã ghi sổ ${doc.doc_no}.` : `Đã huỷ ${doc.doc_no}.`, 'ok'));
      } catch (err) {
        await render(message(err.message));
      }
    },
  }, label);
}

async function tracePage(params, lotNo) {
  const form = filters(
    [
      el('label', {}, 'Lot', el('input', { name: 'lot', value: lotNo ?? '', required: true, placeholder: 'VD: C2401' })),
      el('label', {}, 'Mã hàng (nếu lot trùng)', el('input', { name: 'item', value: params.item ?? '' })),
    ],
    (v) => (location.hash = `#/trace/${encodeURIComponent(v.lot)}${v.item ? `?item=${encodeURIComponent(v.item)}` : ''}`),
  );
  if (!lotNo) return [el('h1', {}, 'Truy vết lot'), form];
  const q = params.item ? `?item=${encodeURIComponent(params.item)}` : '';
  const { lot, moves } = await api(`lots/${encodeURIComponent(lotNo)}/trace${q}`);
  return [
    el('h1', {}, `Truy vết lot ${lot.lot_no}`),
    form,
    el('div', { class: 'panel' }, el('dl', { class: 'kv' },
      el('dt', {}, 'Mã hàng'), el('dd', {}, lot.item_code),
      el('dt', {}, 'Ngày nhận'), el('dd', {}, lot.received_date),
      el('dt', {}, 'Hạn dùng'), el('dd', {}, lot.exp_date ?? '—'),
    )),
    table(
      [
        { label: 'Ngày', value: (r) => r.move_date },
        { label: 'Phiếu', value: (r) => docLink(r.doc_no) },
        { label: 'Loại', value: (r) => DOC_TYPES[r.doc_type] ?? r.doc_type },
        { label: 'Từ', value: (r) => r.from_location },
        { label: 'Đến', value: (r) => r.to_location },
        { label: 'Số lượng', num: true, value: (r) => fmtQty(r.qty) },
      ],
      moves,
    ),
  ];
}

async function importPage() {
  const isKeeper = me.role === 'STOREKEEPER';
  const file = el('input', { type: 'file', accept: '.xlsx', required: true });
  const output = el('div');
  const run = async (dryRun) => {
    const f = file.files[0];
    if (!f) return output.replaceChildren(message('Chọn file Excel trước.'));
    output.replaceChildren(el('p', { class: 'muted' }, dryRun ? 'Đang kiểm tra…' : 'Đang nhập…'));
    try {
      const query = new URLSearchParams({ file: f.name, ...(dryRun ? { dry_run: '1' } : {}) });
      const result = await api(`import?${query}`, 'POST', f);
      if (!dryRun && result.docNo) return void (location.hash = `#/doc/${encodeURIComponent(result.docNo)}`);
      output.replaceChildren(importSummary(result, () => run(false)));
    } catch (err) {
      output.replaceChildren(message(err.message), issuesTable('Lỗi cần sửa trong file', err.details?.errors ?? []));
    }
  };
  const form = el('form', { class: 'filters' }, el('label', {}, 'File Excel (.xlsx)', file), el('button', { class: 'primary', type: 'submit', disabled: !isKeeper }, 'Kiểm tra'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    run(true);
  });
  return [
    el('div', { class: 'page-head' }, el('h1', {}, 'Nhập dữ liệu từ Excel')),
    el(
      'div',
      { class: 'panel' },
      el('p', {}, 'Dùng để đưa dữ liệu ban đầu vào hệ thống: danh mục hàng hóa, vị trí kho và tồn đầu kỳ theo lô.'),
      el('ol', {},
        el('li', {}, 'Tải file mẫu, điền theo hướng dẫn trong sheet "Hướng dẫn". ', el('button', { type: 'button', onclick: downloadTemplate }, 'Tải file mẫu')),
        el('li', {}, 'Chọn file và bấm Kiểm tra: hệ thống báo lỗi từng dòng, chưa ghi gì.'),
        el('li', {}, 'Bấm Nhập: hàng hóa / vị trí được lưu, tồn đầu kỳ thành một phiếu điều chỉnh chờ duyệt. Tồn kho chỉ đổi khi bấm "Duyệt & ghi sổ".'),
      ),
      form,
      !isKeeper && el('p', { class: 'muted' }, 'Chỉ thủ kho (STOREKEEPER) mới nhập được dữ liệu.'),
    ),
    output,
  ];
}

async function downloadTemplate() {
  try {
    const res = await apiFetch('import/template');
    if (!res.ok) throw new Error(`Lỗi ${res.status}`);
    const a = el('a', { href: URL.createObjectURL(await res.blob()), download: 'wms-mau-nhap-du-lieu.xlsx' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (err) {
    alert(`Không tải được file mẫu: ${err.message}`);
  }
}

function importSummary(result, onImport) {
  const count = ({ created, updated }) => `${created} mới, ${updated} cập nhật`;
  const nothingToDo = result.items.created + result.items.updated + result.locations.created + result.locations.updated + result.openingLines === 0;
  return el(
    'div',
    { class: 'panel' },
    message(result.dryRun ? 'File hợp lệ. Chưa có gì được ghi.' : 'Đã nhập xong.', 'ok'),
    el('dl', { class: 'kv' },
      el('dt', {}, 'Hàng hóa'), el('dd', {}, count(result.items)),
      el('dt', {}, 'Vị trí'), el('dd', {}, count(result.locations)),
      el('dt', {}, 'Dòng tồn đầu kỳ'), el('dd', {}, result.openingLines),
    ),
    issuesTable('Lưu ý', result.warnings),
    result.dryRun && !nothingToDo && el('div', { class: 'actions' }, el('button', { class: 'primary', onclick: (e) => { e.target.disabled = true; onImport(); } }, 'Nhập')),
  );
}

function issuesTable(title, issues) {
  if (issues.length === 0) return null;
  return el('div', {}, el('h2', {}, title), table(
    [
      { label: 'Sheet', value: (r) => r.sheet },
      { label: 'Dòng', num: true, value: (r) => r.row || '' },
      { label: 'Nội dung', value: (r) => r.message },
    ],
    issues,
  ));
}

const PAGES = { import: importPage, dashboard: dashboardPage, stock: stockPage, expiring: expiringPage, 'below-min': belowMinPage, docs: docsPage, doc: docPage, trace: tracePage };

function loginPage(error) {
  const input = el('input', { name: 'token', type: 'password', placeholder: 'wms_…', autocomplete: 'off', required: true });
  const form = el('form', {}, el('label', {}, 'API token', input), el('button', { class: 'primary', type: 'submit' }, 'Đăng nhập'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    sessionStorage.setItem(TOKEN_KEY, input.value.trim());
    start();
  });
  show(el('div', { class: 'panel login' },
    el('h1', {}, 'Đăng nhập WMS mini'),
    error && message(error),
    el('p', { class: 'muted' }, 'Dán token do quản trị cấp (yarn cli token create <user> <VIEWER|STOREKEEPER>). Token chỉ lưu trong tab này.'),
    form,
  ));
}

function logout() {
  sessionStorage.removeItem(TOKEN_KEY);
  me = null;
  sidebar.hidden = true;
  who.replaceChildren();
}

async function render(notice) {
  const id = ++renderId;
  const [, page = 'dashboard', arg] = location.hash.split('?')[0].split('/');
  const params = Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] ?? ''));
  for (const a of nav.querySelectorAll('a')) a.classList.toggle('active', a.dataset.page === (page === 'doc' ? 'docs' : page));
  try {
    refreshDraftCount();
    const nodes = await (PAGES[page] ?? dashboardPage)(params, arg && decodeURIComponent(arg));
    if (id === renderId) show(notice ?? '', ...nodes);
  } catch (err) {
    if (!me) return loginPage(err.message);
    if (id === renderId) show(message(err.message));
  }
}

async function refreshDraftCount() {
  try {
    const drafts = await api('documents?status=DRAFT');
    draftCount.textContent = String(drafts.length);
    draftCount.hidden = drafts.length === 0;
  } catch {
    draftCount.hidden = true;
  }
}

async function start() {
  if (!sessionStorage.getItem(TOKEN_KEY)) return loginPage();
  try {
    me = await api('me');
  } catch (err) {
    return loginPage(err.message);
  }
  sidebar.hidden = false;
  who.replaceChildren(
    el('div', { class: 'user' }, me.user),
    el('div', {}, `${me.role === 'STOREKEEPER' ? 'Thủ kho' : 'Chỉ xem'} · ${me.today}`),
    el('div', { class: 'who-actions' },
      helpButton(() => me.role, openDashboard),
      el('button', { onclick: () => { logout(); loginPage(); } }, 'Đăng xuất'),
    ),
  );
  if (!claimAutoTour()) return render();
  await openDashboard();
  startTour(me.role);
}

/** The tour starts on the dashboard, where the KPI cards it points at live. */
async function openDashboard() {
  if (!['', '#', '#/', '#/dashboard'].includes(location.hash)) history.replaceState(null, '', '#/dashboard');
  await render();
}

window.addEventListener('hashchange', () => me && render());
start();
