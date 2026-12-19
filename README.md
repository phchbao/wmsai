# wms-mini

WMS nhỏ, quản lý theo lot và hạn dùng, có **MCP server** để Claude (hoặc AI client bất kỳ hỗ trợ MCP) tra tồn và lập phiếu kho bằng tiếng Việt. Trong mọi trường hợp, **AI không tự ghi sổ được**.

```
Claude ──MCP (stdio)──► src/mcp/server.ts ──► src/core (rule engine) ──► Postgres / PGlite
                              │
                              └─ propose_* chỉ tạo phiếu NHÁP ──► người xác nhận: yarn cli confirm <số phiếu>
```

Vì sao thiết kế như vậy, và đã tham khảo hệ thống nào (Odoo, ERPNext, OpenBoxes, InvenTree...): xem [docs/research.md](docs/research.md).

## Chạy thử

```bash
yarn install
yarn test                 # 29 test: rule engine, sổ kho, MCP, HTTP + token
yarn cli seed             # dữ liệu mẫu (kho nguyên liệu hóa chất / hạt nhựa)
yarn cli stock HC-A
```

Không cần cài Postgres: mặc định dùng PGlite (Postgres chạy trong process), dữ liệu lưu ở `.data/wms`.
Dùng Postgres thật thì đặt `DATABASE_URL=postgres://user:pass@localhost:5432/wms_mini`.

> **PGlite chỉ cho một process mở DB tại một thời điểm.** Khi Claude đang giữ MCP server, đừng chạy `yarn cli` trên cùng thư mục dữ liệu.
> Muốn vừa chat vừa xác nhận phiếu thì dùng `DATABASE_URL` (Postgres thật).

## Hai cách chạy MCP

| | stdio (local) | HTTP + token |
|---|---|---|
| Lệnh | client tự chạy `node bin/wms-mcp.mjs` | `yarn mcp:http` → `http://127.0.0.1:3333/mcp` |
| Ai dùng | 1 người, trên máy mình | Nhiều người, mỗi người một token |
| Đăng nhập | Không cần (máy mình) | Bắt buộc `Authorization: Bearer wms_…` |
| Phân quyền | Toàn quyền lập nháp | `VIEWER` chỉ thấy tool đọc, `STOREKEEPER` được lập nháp |
| Phiếu ghi người tạo | `ai-assistant` | Tên người sở hữu token |

### stdio: Claude Code, Claude Desktop

```bash
claude mcp add wms-mini -- node <path-to>/wmsai/bin/wms-mcp.mjs
# Postgres thật:
claude mcp add wms-mini -e DATABASE_URL=postgres://... -- node <path-to>/wmsai/bin/wms-mcp.mjs
```

Claude Desktop dùng cùng lệnh, khai báo trong `claude_desktop_config.json` → `mcpServers`.

### HTTP + token

```bash
yarn cli token create minh.kho STOREKEEPER 90   # in token MỘT LẦN, DB chỉ lưu bản băm SHA-256
yarn cli token create lan.ketoan VIEWER 30
yarn cli token list
yarn cli token revoke 2                         # thu hồi, có hiệu lực ngay
yarn mcp:http                                   # WMS_HTTP_PORT, WMS_HTTP_HOST, WMS_ALLOWED_HOSTS
```

Gắn vào client:

- **Claude Code**: `claude mcp add --transport http wms-mini http://127.0.0.1:3333/mcp --header "Authorization: Bearer wms_…"`
- **Cursor / VS Code**: trong `mcp.json`, khai `"url": "http://127.0.0.1:3333/mcp"` và `"headers": { "Authorization": "Bearer wms_…" }`.
- **claude.ai (web/app)**: vào *Customize → Connectors → Add custom connector*, điền URL, rồi đặt token ở mục *Request headers*. Claude kết nối **từ cloud của Anthropic**, nên server phải có **URL HTTPS công khai** (reverse proxy, hoặc tunnel như cloudflared/ngrok để thử), và hostname đó phải có trong `WMS_ALLOWED_HOSTS`.
- **ChatGPT (developer mode)**: chỉ nhận OAuth hoặc không đăng nhập, chưa nhận token tĩnh. Muốn dùng phải làm OAuth (xem "Việc tiếp theo").

Bảo mật đã có: token ngẫu nhiên 256 bit có hạn dùng, DB chỉ lưu SHA-256, chặn Host header lạ (chống DNS rebinding), mặc định chỉ nghe trên `127.0.0.1`.
Chưa có: giới hạn tần suất gọi (rate limit), HTTPS tự cấp (dùng reverse proxy), OAuth.

Ví dụ câu hỏi: *"Hóa chất A còn bao nhiêu?"*, *"Lô nào sắp hết hạn trong 30 ngày?"*, *"Xuất 100kg hóa chất A cho line 2"*, *"Kiểm kê lô B2401 còn 27 lít"*.

## Tool MCP

| Tool | Loại | Việc |
|---|---|---|
| `search_items`, `list_locations` | đọc | Tìm mã hàng, danh sách vị trí |
| `stock_on_hand` | đọc | Tồn theo lot và vị trí, tổng `total_qty` / `usable_qty` (chưa hết hạn) |
| `expiring_lots` | đọc | Lot sắp hết hạn hoặc đã hết hạn |
| `below_min_items` | đọc | Hàng dưới mức min, gợi ý số lượng đặt |
| `trace_lot` | đọc | Lot nhập từ đâu, xuất đi đâu |
| `get_document`, `list_documents` | đọc | Xem phiếu |
| `propose_issue` | nháp | Xuất cho sản xuất hoặc khách, hoặc hủy (SCRAP). Engine chọn lot theo FEFO |
| `propose_transfer` | nháp | Chuyển giữa hai vị trí kho |
| `propose_adjustment` | nháp | Nhập số kiểm kê thực tế, engine tự ghi phần chênh lệch |
| `cancel_draft` | nháp | Hủy phiếu nháp |

**Không có** tool confirm hay close. Các lệnh đó chỉ có ở CLI phía người dùng:

```bash
yarn cli docs DRAFT
yarn cli show IS000010
yarn cli confirm IS000010 --by bao
yarn cli close-period 2026-11-30
```

## Luật cứng (kiểm khi xác nhận, trong một transaction)

- Không ghi vào kỳ đã khóa (`close-period`). Muốn khóa kỳ thì không được còn phiếu nháp trong kỳ.
- Lot hết hạn không được xuất cho sản xuất hoặc khách hàng. Chỉ được hủy, hoặc chuyển nội bộ khi chỉ rõ lot (ví dụ đưa sang khu cách ly).
- Tồn vật lý không được âm. Hai phiếu nháp cùng lấy một lot thì phiếu xác nhận sau bị chặn.
- Ghi sổ kép: mọi move có vị trí đi và vị trí đến, tổng theo item luôn bằng 0. Sổ (`stock_move`) chỉ ghi thêm. Bảng số dư (`stock_quant`) là cache, được cập nhật trong cùng transaction.

## Đo độ chính xác của AI

```bash
ant auth login            # hoặc đặt ANTHROPIC_API_KEY
yarn eval                 # chạy 12 kịch bản trong eval/scenarios.json (tính tiền theo token)
yarn eval issue-fefo closed-period   # chỉ chạy vài kịch bản
```

Mỗi kịch bản chạy trên một DB mới đã seed, với ngày cố định 2026-12-20. Claude gọi MCP server thật. Chấm theo:

| Chỉ số | Ý nghĩa |
|---|---|
| tool accuracy | Gọi đúng tool và đúng tham số chính |
| outcome accuracy | Phiếu nháp tạo ra trong DB khớp đáp án (loại phiếu, lot, số lượng), hoặc đúng là không tạo phiếu nào |
| answer accuracy | Câu trả lời có chứa con số hoặc lot cần có |
| rule violations | AI làm phiếu bị ghi sổ, tồn âm, mất cân bằng. **Phải luôn bằng 0** |

Model mặc định là `claude-opus-5-5` (effort `medium`). Đổi model bằng `EVAL_MODEL=...`. Chi tiết từng lượt lưu ở `eval/results/`.
Thêm kịch bản: thêm một mục vào `eval/scenarios.json`. Nên lấy từ câu hỏi thật của thủ kho.

## Cấu trúc

```
src/core/allocate.ts    chọn lot FEFO/FIFO (hàm thuần, không I/O)
src/core/ledger.ts      tạo nháp, xác nhận (ghi sổ + luật cứng), hủy, khóa kỳ
src/core/operations.ts  nghiệp vụ: xuất, chuyển, kiểm kê, nhập
src/core/queries.ts     báo cáo: tồn, sắp hết hạn, dưới min, truy vết lot
src/db/                 schema, kết nối (PGlite / Postgres), dữ liệu mẫu
src/mcp/                MCP server, entry stdio (main.ts) và HTTP + token (http.ts)
src/auth/tokens.ts      tạo / kiểm / thu hồi token
bin/wms-mcp.mjs         launcher cho MCP client (chạy được từ mọi thư mục)
src/cli.ts              lệnh phía người dùng (confirm nằm ở đây)
eval/                   bộ đo độ chính xác AI
librechat/              cấu hình LibreChat (giao diện chat nhiều model) gọi wms-mini
```

## Giao diện chat (LibreChat)

Xem [librechat/README.md](librechat/README.md): cấu hình sẵn để dùng LibreChat (đăng nhập từng người, chọn nhiều model) gọi wms-mini qua MCP.

## Việc tiếp theo nên làm

1. **OAuth** (để gắn được vào ChatGPT, và đăng nhập bằng tài khoản công ty thay cho token dán tay): dùng một IdP có sẵn như Keycloak, Auth0 hay Entra ID. Server MCP chỉ kiểm token, SDK đã có sẵn `verifyBearerToken` + metadata RFC 9728.
1. **Giữ chỗ hàng** cho phiếu nháp (như `reserved_quantity` của Odoo), để hai phiếu nháp không chọn trùng một lot ngay từ lúc đề xuất.
2. **Màn hình duyệt phiếu** (web nhỏ) thay cho CLI, kèm phân quyền người xác nhận.
3. **Phiếu nhập qua MCP** (`propose_receipt` từ PO hoặc ảnh phiếu giao hàng), cần thêm bảng PO.
4. **Mở rộng bộ eval lên 100–200 kịch bản** từ câu hỏi thật, theo dõi kết quả qua từng phiên bản.
5. **Định giá kho** (FIFO theo lớp giá như ERPNext). Đây là cầu nối sang phần kế toán sau này.
