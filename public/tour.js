// Guided tour: dims the page, spotlights one part at a time and explains it in a popover with an arrow.
// Shown once per browser session after login until the user ticks "Không hiện lại"; the ? button in the sidebar
// replays it or turns auto-show back on. Positions are set through CSSOM (element.style), which the CSP allows.
const AUTO_KEY = 'wms.tour.auto';
const SEEN_KEY = 'wms.tour.seen';
const GAP = 14;

export const isTourAuto = () => localStorage.getItem(AUTO_KEY) !== 'off';
export const setTourAuto = (on) => localStorage.setItem(AUTO_KEY, on ? 'on' : 'off');

/** True once per tab session, while auto-show is on. */
export function claimAutoTour() {
  if (!isTourAuto() || sessionStorage.getItem(SEEN_KEY)) return false;
  sessionStorage.setItem(SEEN_KEY, '1');
  return true;
}

function tourSteps(role) {
  const keeper = role === 'STOREKEEPER';
  return [
    { title: 'Chào mừng đến WMS mini 👋', body: 'Hướng dẫn nhanh khoảng 1 phút: mỗi bước sẽ khoanh sáng một phần màn hình. Dùng phím ← → hoặc nút bên dưới, Esc để đóng.' },
    { target: ['.kpis'], title: 'Tổng quan mỗi sáng', body: 'Bốn con số cần chú ý: phiếu chờ duyệt, lot đã hết hạn, lot sắp hết hạn và hàng dưới tồn tối thiểu. Bấm vào một thẻ để mở danh sách chi tiết.' },
    { target: ['#nav a[data-page=stock]', '#nav a[data-page=expiring]', '#nav a[data-page=below-min]'], title: 'Tồn kho', body: 'Tồn theo mặt hàng, lot và vị trí (lot hết hạn tô đỏ), các lot sắp hết hạn để xuất trước (FEFO), và gợi ý số lượng cần đặt thêm.' },
    {
      target: ['#nav a[data-page=docs]'],
      title: 'Phiếu kho & duyệt',
      body: keeper
        ? 'Trợ lý AI chỉ lập phiếu NHÁP. Số màu cam là số phiếu đang chờ bạn. Mở phiếu, kiểm tra rồi bấm "Duyệt & ghi sổ": chỉ lúc đó tồn kho mới thay đổi.'
        : 'Trợ lý AI chỉ lập phiếu NHÁP; thủ kho duyệt thì tồn mới thay đổi. Tài khoản của bạn chỉ xem được phiếu.',
    },
    { target: ['#nav a[data-page=trace]'], title: 'Truy vết lot', body: 'Nhập số lô để xem lô đó đã nhập từ đâu, chuyển qua những vị trí nào và xuất cho ai, theo thứ tự thời gian.' },
    {
      target: ['#nav a[data-page=import]'],
      title: 'Nhập từ Excel',
      body: keeper
        ? 'Đang dùng Excel? Tải file mẫu, dán danh mục hàng, vị trí và tồn đầu kỳ, bấm Kiểm tra. Tồn đầu kỳ thành một phiếu nháp để bạn duyệt.'
        : 'Thủ kho dùng mục này để đưa danh mục và tồn đầu kỳ từ Excel vào hệ thống.',
    },
    { target: ['#help-btn'], title: 'Xem lại bất cứ lúc nào', body: 'Bấm nút ? này để chạy lại hướng dẫn, hoặc bật/tắt việc tự hiện hướng dẫn khi đăng nhập.' },
    { title: 'Sẵn sàng!', body: 'Muốn hỏi nhanh ("HC-A còn bao nhiêu?", "xuất 50 kg HC-A cho sản xuất") thì dùng khung chat trợ lý kho. Mọi phiếu AI lập đều chờ người duyệt trên màn hình này. Cách dùng chat: nút ? → “Hướng dẫn dùng trợ lý chat”.' },
  ];
}

const div = (cls, ...children) => {
  const node = document.createElement('div');
  node.className = cls;
  node.append(...children);
  return node;
};

function button(text, cls, onclick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = text;
  b.addEventListener('click', onclick);
  return b;
}

let active = null;

/** Runs the tour over the parts of the page that exist right now (steps whose target is missing are skipped). */
export function startTour(role) {
  active?.close();
  const tour = {
    steps: tourSteps(role).filter((s) => !s.target || s.target.some((sel) => document.querySelector(sel))),
    index: 0,
    ...tourElements(),
  };
  const place = () => positionTour(tour, targetRect(tour.steps[tour.index]));
  const onKey = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'ArrowRight') go(tour.index + 1);
    if (e.key === 'ArrowLeft') go(tour.index - 1);
  };
  function close() {
    setTourAuto(!tour.hide.checked);
    removeEventListener('keydown', onKey);
    removeEventListener('resize', place);
    removeEventListener('scroll', place, true);
    for (const n of [tour.block, tour.spot, tour.pop]) n.remove();
    active = null;
  }
  function go(to) {
    if (to < 0) return;
    if (to >= tour.steps.length) return close();
    tour.index = to;
    const next = renderStep(tour, { go, close });
    const target = tour.steps[to].target && document.querySelector(tour.steps[to].target[0]);
    target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    tour.pop.classList.remove('show');
    requestAnimationFrame(() => {
      place();
      tour.pop.classList.add('show');
      next.focus({ preventScroll: true });
    });
  }
  addEventListener('keydown', onKey);
  addEventListener('resize', place);
  addEventListener('scroll', place, true);
  active = { close };
  go(0);
}

function tourElements() {
  const block = div('tour-block');
  const spot = div('tour-spot');
  const pop = div('tour-pop');
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-live', 'polite');
  document.body.append(block, spot, pop);
  const hide = document.createElement('input');
  hide.type = 'checkbox';
  hide.checked = !isTourAuto();
  const hideLabel = document.createElement('label');
  hideLabel.className = 'tour-hide';
  hideLabel.append(hide, ' Không hiện lại lần sau');
  return { block, spot, pop, hide, hideLabel };
}

/** Fills the popover for the current step; returns the main button so it can take focus. */
function renderStep({ steps, index, pop, hideLabel }, { go, close }) {
  const step = steps[index];
  const last = index === steps.length - 1;
  const title = div('tour-title');
  title.textContent = step.title;
  const body = div('tour-body');
  body.textContent = step.body;
  const counter = div('tour-counter');
  counter.textContent = `${index + 1}/${steps.length}`;
  const dots = div('tour-dots', ...steps.map((_, i) => div(i === index ? 'on' : '')));
  const row = div('tour-buttons');
  if (!last) row.append(button('Bỏ qua', 'tour-skip', close));
  if (index > 0) row.append(button('← Trước', '', () => go(index - 1)));
  const next = button(last ? 'Bắt đầu dùng' : 'Tiếp →', 'primary', () => go(index + 1));
  row.append(next);
  pop.replaceChildren(div('tour-head', title, counter), body, dots, div('tour-foot', hideLabel, row));
  return next;
}

/** Box around every target of a step (a step may point at a group of menu links). */
function targetRect(step) {
  const rects = (step.target ?? []).map((sel) => document.querySelector(sel)?.getBoundingClientRect()).filter(Boolean);
  if (rects.length === 0) return null;
  const pad = 6;
  const left = Math.min(...rects.map((r) => r.left)) - pad;
  const top = Math.min(...rects.map((r) => r.top)) - pad;
  const right = Math.max(...rects.map((r) => r.right)) + pad;
  const bottom = Math.max(...rects.map((r) => r.bottom)) + pad;
  return { left, top, width: right - left, height: bottom - top };
}

/** Moves the spotlight onto rect and puts the popover beside it (right, else below, else above); no rect = centered. */
function positionTour({ spot, pop }, rect) {
  const shown = pop.classList.contains('show') ? 'show' : '';
  spot.classList.toggle('center', !rect);
  if (!rect) {
    Object.assign(spot.style, { left: '50%', top: '50%', width: '0px', height: '0px' });
    pop.className = `tour-pop place-center ${shown}`;
    Object.assign(pop.style, { left: `${(innerWidth - pop.offsetWidth) / 2}px`, top: `${(innerHeight - pop.offsetHeight) / 2}px` });
    return;
  }
  Object.assign(spot.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  const { side, left, top, arrow } = popoverPlacement(rect, { w: pop.offsetWidth, h: pop.offsetHeight });
  pop.style.setProperty('--arrow', `${arrow}px`);
  pop.className = `tour-pop place-${side} ${shown}`;
  Object.assign(pop.style, { left: `${left}px`, top: `${Math.max(12, top)}px` });
}

function popoverPlacement(rect, { w, h }) {
  const clamp = (v, max) => Math.max(12, Math.min(v, max - 12));
  if (rect.left + rect.width + GAP + w < innerWidth) {
    const top = clamp(rect.top + rect.height / 2 - h / 2, innerHeight - h);
    return { side: 'right', left: rect.left + rect.width + GAP, top, arrow: rect.top + rect.height / 2 - top };
  }
  const side = rect.top + rect.height + GAP + h < innerHeight ? 'bottom' : 'top';
  const left = clamp(rect.left + rect.width / 2 - w / 2, innerWidth - w);
  const top = side === 'bottom' ? rect.top + rect.height + GAP : rect.top - GAP - h;
  return { side, left, top, arrow: rect.left + rect.width / 2 - left };
}

/** The ? button in the sidebar and its small menu: replay the tour, toggle auto-show. */
export function helpButton(getRole, beforeTour) {
  const wrap = div('help');
  const menu = div('help-menu');
  menu.hidden = true;
  const btn = button('?', 'help-btn', () => {
    menu.hidden = !menu.hidden;
    auto.checked = isTourAuto();
  });
  btn.id = 'help-btn';
  btn.title = 'Hướng dẫn';
  btn.setAttribute('aria-label', 'Hướng dẫn');

  const auto = document.createElement('input');
  auto.type = 'checkbox';
  auto.addEventListener('change', () => setTourAuto(auto.checked));
  const autoLabel = document.createElement('label');
  autoLabel.append(auto, ' Tự hiện khi đăng nhập');

  menu.append(
    button('▶ Xem lại hướng dẫn', '', async () => {
      menu.hidden = true;
      await beforeTour();
      startTour(getRole());
    }),
    button('💬 Hướng dẫn dùng trợ lý chat ↗', '', () => {
      menu.hidden = true;
      window.open('/guide', '_blank', 'noopener');
    }),
    autoLabel,
  );
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) menu.hidden = true;
  });
  wrap.append(menu, btn);
  return wrap;
}
