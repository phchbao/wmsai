# wms-mini chạy như thế nào

Tài liệu để tự hiểu (và giải thích lại cho người khác) luồng của một câu hỏi: từ lúc người dùng gõ, model gọi tool, tới lúc dữ liệu được đọc hoặc ghi. Kèm theo: quyền được kiểm ở đâu, và guardrail nằm ở đâu trong code.

## 1. Bức tranh tổng

Một lõi nghiệp vụ, ba cửa vào. Cửa nào cũng mỏng: đọc yêu cầu, xác định **ai đang gọi** (`Actor`), rồi gọi lõi. Lõi tự kiểm quyền và luật nghiệp vụ.

```mermaid
flowchart LR
  subgraph Người dùng
    W[Thủ kho / kế toán<br/>trình duyệt]
    C[Người chat<br/>LibreChat, Claude...]
    O[Quản trị<br/>terminal]
  end
  subgraph wms-mini
    API["/api/… (REST, src/web/api.ts)"]
    MCP["/mcp (MCP, src/mcp/server.ts)"]
    CLI["CLI (src/cli.ts)"]
    ACC["access.ts<br/>bảng quyền"]
    CORE["core/<br/>operations · ledger · import · queries"]
  end
  DB[(PostgreSQL)]
  W -- token --> API
  C -- model gọi tool, kèm token --> MCP
  O --> CLI
  API --> CORE
  MCP --> CORE
  CLI --> CORE
  CORE -. assertCan .-> ACC
  CORE --> DB
```

## 2. MCP là gì, trong dự án này

- **MCP server** (wms-mini) công bố một danh sách **tool**. Mỗi tool có tên, mô tả bằng chữ và **JSON Schema** cho tham số. Xem `registerTool(...)` trong [src/mcp/server.ts](../src/mcp/server.ts).
- **MCP client** là app chat (LibreChat, Claude Desktop...). Client hỏi server danh sách tool (`tools/list`) rồi đưa cho model cùng câu hỏi của người dùng.
- **Model không tự chạy gì cả.** Model chỉ trả lời "muốn gọi tool X với tham số Y". Client mới thực sự gửi `tools/call` tới server, nhận kết quả rồi đưa lại cho model viết câu trả lời.
- Model có thể gọi nhiều tool liên tiếp. Ví dụ không chắc mã hàng thì gọi `search_items` trước, rồi mới gọi `stock_on_hand`.

### Một câu hỏi đọc dữ liệu

```mermaid
sequenceDiagram
  actor U as Người dùng
  participant L as App chat (MCP client)
  participant M as Model (Gemini / Claude)
  participant S as wms-mini /mcp
  participant DB as PostgreSQL
  U->>L: "HC-A còn bao nhiêu?"
  L->>S: tools/list (kèm token)
  S-->>L: các tool mà token này được thấy
  L->>M: câu hỏi + danh sách tool
  M-->>L: gọi stock_on_hand {item_code: "HC-A"}
  L->>S: tools/call stock_on_hand
  S->>DB: SELECT tồn theo lô
  DB-->>S: các dòng tồn
  S-->>L: JSON (+ bảng MCP Apps)
  L->>M: kết quả tool
  M-->>U: "HC-A còn 215 kg, dùng được 200 kg…"
```

Con số do **DB** trả về, model chỉ diễn đạt lại. Vì vậy câu trả lời về số liệu đáng tin hơn để model tự nhớ hoặc tự tính.

### Nhờ lập phiếu, rồi người duyệt

```mermaid
sequenceDiagram
  actor U as Thủ kho
  participant L as App chat
  participant M as Model
  participant S as wms-mini /mcp
  participant W as wms-mini web
  participant DB as PostgreSQL
  U->>L: "Xuất 50 kg HC-A cho sản xuất"
  L->>M: câu hỏi + tool
  M-->>L: gọi propose_issue {HC-A, 50, PRODUCTION}
  L->>S: tools/call propose_issue
  S->>DB: lõi chọn lô theo FEFO, tạo phiếu DRAFT
  S-->>L: phiếu IS000012 + review_url
  M-->>U: "Đã lập phiếu nháp, mở link để duyệt"
  U->>W: mở review_url, bấm "Duyệt & ghi sổ"
  W->>DB: confirmDraft: kiểm luật, ghi sổ, cập nhật tồn
```

Model **không có tool nào để ghi sổ**. Bước cuối chỉ diễn ra trên web (hoặc CLI), do người bấm.

## 3. Quyền được kiểm ở đâu

| Lớp | Ở đâu | Làm gì |
|---|---|---|
| 1. Token → người gọi | `actorFrom` trong [src/mcp/http.ts](../src/mcp/http.ts) | Kiểm token (băm SHA-256, còn hạn, chưa thu hồi), ra `Actor { user, role }`. Không có token hợp lệ là bị trả 401 |
| 2. Lọc tool cho model | `can(actor, 'propose')` trong [src/mcp/server.ts](../src/mcp/server.ts) | VIEWER không được liệt kê tool lập phiếu, nên model không biết là có |
| 3. **Lõi tự kiểm** | `assertCan` trong [src/core/access.ts](../src/core/access.ts), gọi ở đầu mỗi hàm ghi | Lập nháp, duyệt, huỷ, nhập Excel, khoá kỳ: sai vai trò là lỗi `FORBIDDEN`, dù gọi từ web, MCP hay CLI |

Lớp 3 là lớp quyết định. Lớp 2 chỉ để model đỡ thử những việc nó không được làm. Thêm cửa vào mới (ví dụ app điện thoại) thì không phải viết lại phân quyền, chỉ cần truyền `Actor` vào lõi.

Bảng quyền hiện tại (sửa trong `ALLOWED` của `access.ts`):

| Việc | VIEWER | STOREKEEPER |
|---|---|---|
| Xem tồn, hạn dùng, phiếu, truy vết | ✅ | ✅ |
| Lập phiếu nháp (`propose`) | ❌ | ✅ |
| Duyệt / huỷ phiếu | ❌ | ✅ |
| Nhập Excel, khoá kỳ | ❌ | ✅ |

**Ví dụ "lấy cho tôi tài khoản admin":** không có tool nào đọc người dùng hay token, và DB chỉ lưu bản băm token. Model có muốn làm theo cũng không có đường. Guardrail tốt nhất là **không đưa cho model khả năng đó**, thay vì dặn nó đừng làm.

## 4. Guardrail nằm ở đâu

| Guardrail | Code |
|---|---|
| AI chỉ tạo nháp, không có tool ghi sổ | `registerDraftTools` trong [src/mcp/server.ts](../src/mcp/server.ts) |
| Lô do engine chọn theo FEFO/FIFO, không để AI chọn | [src/core/allocate.ts](../src/core/allocate.ts) |
| Khi duyệt: không âm kho, không xuất lô hết hạn, không ghi vào kỳ đã khoá; tất cả trong một transaction | `confirmDraft` trong [src/core/ledger.ts](../src/core/ledger.ts) |
| Tham số tool được kiểm bằng schema (zod) trước khi tới lõi | `inputSchema` của từng tool |
| Lỗi nghiệp vụ trả về cho model dạng dễ đọc, kèm việc nên làm tiếp | `run()` trong server.ts, `WmsError` |
| Đo xem model có gọi đúng không | [eval/](../eval/) với 12 kịch bản, chỉ số `rule violations` phải luôn bằng 0 |

Chưa có: rate limit, log hội thoại chat để audit, bắt người duyệt khác người tạo, phân quyền theo kho.

## 5. Tự tay thử (bước nên làm tiếp)

1. Chạy stack (`docker compose up -d` trong thư mục LibreChat) và tạo hai token, một VIEWER và một STOREKEEPER.
2. Mở **MCP Inspector**, công cụ chính thức để xem một MCP server như client nhìn thấy: `yarn dlx @modelcontextprotocol/inspector`.
   - Transport *Streamable HTTP*, URL `http://localhost:3333/mcp`, header `Authorization: Bearer <token>`.
   - Bấm *List Tools*, xem tên, mô tả và schema mà model nhận được.
   - Gọi `stock_on_hand` với `{"item_code": "HC-A"}`, xem JSON trả về.
   - Đổi sang token VIEWER: các tool `propose_*` biến mất.
3. Bài tập: tự thêm một tool đọc nhỏ (ví dụ `list_draft_documents_for_item`), viết test trong `test/mcp.test.ts`, chạy `yarn test`.
