// Step-by-step guide for the chat (LibreChat) side. The left pane is a simplified mock of the chat screen:
// each step shows one scene and moves an animated pointer onto the part to click. Text uses text nodes only.
const STEPS = [
  {
    scene: 'login',
    target: 'login',
    title: 'Mở trang chat và đăng nhập',
    body: ['Mở `http://localhost:3080` (hoặc địa chỉ quản trị gửi). Lần đầu bấm “Đăng ký” để tạo tài khoản bằng email của bạn.', 'Mỗi người một tài khoản: lịch sử chat và API key là của riêng bạn.'],
  },
  {
    scene: 'model',
    target: 'preset',
    title: 'Chọn “Trợ lý kho”',
    body: ['Bấm ô tên model trên cùng và chọn **Trợ lý kho (Gemini)** (có gói miễn phí) hoặc **Trợ lý kho (Claude)**.', 'Preset này đã có sẵn lời dặn tiếng Việt và nối với kho, không cần chỉnh gì thêm.'],
  },
  {
    scene: 'key',
    target: 'key',
    title: 'Dán API key của model (một lần)',
    body: ['Lần đầu gửi tin, chat sẽ hỏi API key. Gemini: tạo miễn phí ở Google AI Studio. Claude: tạo ở Claude Console.', 'Key được mã hoá và chỉ gắn với tài khoản của bạn. Không gửi key cho người khác.'],
  },
  {
    scene: 'token',
    target: 'gear',
    title: 'Gắn token kho',
    body: ['Thanh bên trái → biểu tượng **MCP Servers** → thẻ **Kho WMS** → bánh răng ⚙ → dán token `wms_…` do quản trị cấp → Lưu.', 'Token quyết định bạn là ai và được làm gì: VIEWER chỉ xem, STOREKEEPER được nhờ lập phiếu.'],
  },
  {
    scene: 'ask',
    target: 'app',
    typing: 'HC-A còn bao nhiêu?',
    title: 'Hỏi như nói chuyện',
    body: ['Ví dụ: “HC-A còn bao nhiêu?”, “lô nào sắp hết hạn trong 30 ngày?”, “hàng nào dưới tồn tối thiểu?”.', 'Kết quả hiện thành bảng ngay trong khung chat. Nếu chỉ thấy nút “Open app”, bấm vào để mở bảng.'],
  },
  {
    scene: 'draft',
    target: 'review',
    typing: 'Xuất 50 kg HC-A cho sản xuất',
    title: 'Nhờ lập phiếu',
    body: ['“Xuất 50 kg HC-A cho sản xuất”, “chuyển lô C2403 từ khu QC về kho”, “kiểm kê HC-B lô B2401 còn 28 L”.', 'AI tự chọn lô theo FEFO và lập **phiếu nháp**. Tồn kho chưa đổi. Bấm “Mở trang duyệt”.'],
  },
  {
    scene: 'approve',
    target: 'approve',
    title: 'Thủ kho duyệt trên màn hình kho',
    body: ['Trang phiếu mở trên màn hình kho. Kiểm tra lô, vị trí, số lượng rồi bấm **Duyệt & ghi sổ**, hoặc Huỷ phiếu nếu sai.', 'Chỉ STOREKEEPER thấy nút duyệt. Khi duyệt, hệ thống kiểm lại: đủ tồn, lô chưa hết hạn, kỳ chưa khoá.'],
  },
  {
    scene: 'tips',
    target: null,
    title: 'Vài lưu ý',
    body: ['AI không bao giờ tự ghi sổ. Mọi thay đổi tồn đều có người duyệt, ghi tên người tạo và người duyệt.', 'Cần xem kỹ hơn (lọc, truy vết lô, nhập Excel) thì dùng **màn hình kho** ở `http://localhost:3333`.'],
  },
];

const $ = (id) => document.getElementById(id);
const mock = $('mock');
const pointer = $('g-pointer');
const typing = $('m-typing');
let index = 0;
let typingTimer = 0;

/** Turns `code` and **bold** in step text into elements; everything else stays plain text. */
function richText(text) {
  const p = document.createElement('p');
  for (const part of text.split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
    if (part.startsWith('`')) p.append(Object.assign(document.createElement('code'), { textContent: part.slice(1, -1) }));
    else if (part.startsWith('**')) p.append(Object.assign(document.createElement('b'), { textContent: part.slice(2, -2) }));
    else p.append(part);
  }
  return p;
}

function buildStepList() {
  $('g-steps').replaceChildren(
    ...STEPS.map((step, i) => {
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: `${i + 1}. ${step.title}` });
      button.addEventListener('click', () => show(i));
      const li = document.createElement('li');
      li.append(button);
      return li;
    }),
  );
}

function typeInto(text) {
  clearInterval(typingTimer);
  typing.textContent = '';
  if (!text || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  let n = 0;
  typingTimer = setInterval(() => {
    typing.textContent = text.slice(0, ++n);
    if (n >= text.length) clearInterval(typingTimer);
  }, 45);
}

function placePointer() {
  const target = STEPS[index].target && mock.querySelector(`[data-scene="${STEPS[index].scene}"] [data-target="${STEPS[index].target}"], .m-rail [data-target="${STEPS[index].target}"], .m-top [data-target="${STEPS[index].target}"]`);
  pointer.hidden = !target;
  for (const node of mock.querySelectorAll('.hl')) node.classList.remove('hl');
  if (!target) return;
  target.classList.add('hl');
  const box = mock.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  pointer.style.left = `${rect.left - box.left + rect.width * 0.6}px`;
  pointer.style.top = `${rect.top - box.top + rect.height * 0.55}px`;
}

function show(i) {
  index = Math.max(0, Math.min(i, STEPS.length - 1));
  const step = STEPS[index];
  for (const scene of mock.querySelectorAll('[data-scene]')) scene.classList.toggle('on', scene.dataset.scene === step.scene);
  mock.dataset.step = step.scene;
  $('g-count').textContent = `Bước ${index + 1}/${STEPS.length}`;
  $('g-title').textContent = step.title;
  $('g-body').replaceChildren(...step.body.map(richText));
  $('g-prev').disabled = index === 0;
  $('g-next').textContent = index === STEPS.length - 1 ? 'Xong ✓' : 'Tiếp →';
  for (const [n, li] of [...$('g-steps').children].entries()) li.classList.toggle('on', n === index);
  typeInto(step.typing);
  history.replaceState(null, '', `#${index + 1}`);
  requestAnimationFrame(placePointer);
}

$('g-prev').addEventListener('click', () => show(index - 1));
$('g-next').addEventListener('click', () => (index === STEPS.length - 1 ? (location.href = '/') : show(index + 1)));
addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight') show(index + 1);
  if (e.key === 'ArrowLeft') show(index - 1);
});
addEventListener('resize', placePointer);

buildStepList();
show(Number(location.hash.slice(1)) - 1 || 0);
