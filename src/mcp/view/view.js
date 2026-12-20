// MCP Apps view for wms-mini. `App` comes from the ext-apps runtime inlined just above this code.
// Tool results carry structuredContent = { view, data }. All text goes in through text nodes.
const root = document.getElementById('root');

const DOC_TYPES = { RECEIPT: 'Phiếu nhập', ISSUE: 'Phiếu xuất', TRANSFER: 'Phiếu chuyển kho', ADJUSTMENT: 'Phiếu điều chỉnh kiểm kê', SCRAP: 'Phiếu huỷ hàng' };
const STATUSES = { DRAFT: 'Chờ duyệt', DONE: 'Đã ghi sổ', CANCELLED: 'Đã huỷ' };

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

function table(columns, rows, rowClass) {
  if (rows.length === 0) return el('div', { class: 'empty' }, 'Không có dữ liệu.');
  return el(
    'table',
    {},
    el('thead', {}, el('tr', {}, columns.map((c) => el('th', { class: c.num ? 'num' : '' }, c.label)))),
    el('tbody', {}, rows.map((r) => el('tr', { class: rowClass?.(r) }, columns.map((c) => el('td', { class: c.num ? 'num' : '' }, c.value(r)))))),
  );
}

function stockView({ rows, totals }) {
  return [
    el('h3', {}, 'Tồn kho'),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Tổng tồn', num: true, value: (r) => fmtQty(r.total_qty) },
        { label: 'Dùng được', num: true, value: (r) => fmtQty(r.usable_qty) },
        { label: 'ĐVT', value: (r) => r.uom },
      ],
      totals,
    ),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Vị trí', value: (r) => r.location_code },
        { label: 'Lot', value: (r) => r.lot_no },
        { label: 'Hạn dùng', value: (r) => [r.exp_date ?? '—', ' ', r.expired && badge('Hết hạn', 'bad')] },
        { label: 'Số lượng', num: true, value: (r) => fmtQty(r.qty) },
      ],
      rows,
      (r) => (r.expired ? 'expired' : ''),
    ),
  ];
}

function expiringView(rows) {
  return [
    el('h3', {}, 'Lot sắp hết hạn'),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Lot', value: (r) => r.lot_no },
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

function belowMinView(rows) {
  return [
    el('h3', {}, 'Dưới tồn tối thiểu'),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Tồn', num: true, value: (r) => fmtQty(r.on_hand) },
        { label: 'Tối thiểu', num: true, value: (r) => fmtQty(r.min_qty) },
        { label: 'Gợi ý đặt', num: true, value: (r) => `${fmtQty(r.suggested_order_qty)} ${r.uom}` },
      ],
      rows,
    ),
  ];
}

/** Fresh proposal from propose_*: lines carry engine-chosen lots. */
function draftView(p) {
  return [
    el('h3', {}, `${DOC_TYPES[p.docType] ?? p.docType} ${p.docNo}`, badge(STATUSES.DRAFT, 'DRAFT')),
    el('div', { class: 'sub' }, `Ngày ${p.docDate} · lot do rule engine chọn (FEFO)`),
    table(
      [
        { label: 'Lot', value: (r) => r.lotNo },
        { label: 'Vị trí', value: (r) => r.locationCode },
        { label: 'Hạn dùng', value: (r) => r.expDate ?? '—' },
        { label: 'Số lượng', num: true, value: (r) => fmtQty(r.qty) },
      ],
      p.lines,
    ),
    ...documentActions(p.docNo, 'DRAFT', p.review_url),
  ];
}

function documentView(d) {
  return [
    el('h3', {}, `${DOC_TYPES[d.doc_type] ?? d.doc_type} ${d.doc_no}`, badge(STATUSES[d.status] ?? d.status, d.status)),
    el('div', { class: 'sub' }, `Ngày ${d.doc_date} · tạo bởi ${d.created_by}${d.confirmed_by ? ` · duyệt bởi ${d.confirmed_by}` : ''}`),
    table(
      [
        { label: 'Mã hàng', value: (r) => r.item_code },
        { label: 'Lot', value: (r) => r.lot_no },
        { label: 'Từ', value: (r) => r.from_location },
        { label: 'Đến', value: (r) => r.to_location },
        { label: 'Số lượng', num: true, value: (r) => fmtQty(r.qty) },
      ],
      d.lines,
    ),
    ...documentActions(d.doc_no, d.status, d.review_url),
  ];
}

// Confirming is deliberately not offered here: it happens on the web screen, by a STOREKEEPER.
function documentActions(docNo, status, reviewUrl) {
  return [
    el(
      'div',
      { class: 'actions' },
      reviewUrl && app.getHostCapabilities()?.openLinks && el('button', { class: 'primary', onclick: () => app.openLink({ url: reviewUrl }) }, status === 'DRAFT' ? 'Mở trang duyệt' : 'Xem trên web'),
      el('button', { onclick: (e) => callTool(e, { name: 'get_document', args: { doc_no: docNo } }) }, 'Làm mới'),
      status === 'DRAFT' && el('button', { class: 'danger', onclick: (e) => callTool(e, { name: 'cancel_draft', args: { doc_no: docNo }, question: `Huỷ phiếu nháp ${docNo}?` }) }, 'Huỷ nháp'),
    ),
    status === 'DRAFT' && el('div', { class: 'note' }, 'Tồn kho chưa thay đổi. Thủ kho duyệt trên web thì phiếu mới được ghi sổ.'),
  ];
}

async function callTool(event, { name, args, question }) {
  if (question && !confirm(question)) return;
  event.target.disabled = true;
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (name === 'cancel_draft' && !result.isError) return renderResult(await app.callServerTool({ name: 'get_document', arguments: args }));
    renderResult(result);
  } catch (err) {
    event.target.disabled = false;
    root.append(el('div', { class: 'error' }, String(err?.message ?? err)));
  }
}

const VIEWS = { stock: stockView, expiring: expiringView, 'below-min': belowMinView, draft: draftView, document: documentView };

function renderResult(result) {
  if (result.isError) {
    const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
    let message = text;
    try {
      message = JSON.parse(text).message ?? text;
    } catch {
      // Not JSON (an SDK or transport error): show the raw text.
    }
    return root.replaceChildren(el('div', { class: 'error' }, message || 'Lỗi.'));
  }
  const view = VIEWS[result.structuredContent?.view];
  root.className = '';
  const nodes = view ? view(result.structuredContent.data) : [el('div', { class: 'empty' }, 'Không có gì để hiển thị.')];
  root.replaceChildren(...nodes.filter((n) => n != null && n !== false));
}

function applyTheme(theme) {
  if (theme) document.documentElement.dataset.theme = theme;
}

const app = new App({ name: 'wms-mini-view', version: '0.1.0' }, {}, { autoResize: true });
app.ontoolresult = renderResult;
app.onhostcontextchanged = (ctx) => applyTheme(ctx.theme);
await app.connect();
applyTheme(app.getHostContext()?.theme);
