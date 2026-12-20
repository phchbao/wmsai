# Tham khảo trước khi thiết kế

Mục tiêu: lấy những quyết định thiết kế đã được kiểm chứng ở các hệ thống phổ biến, chỉ giữ phần tối thiểu cho một WMS mini mà AI thao tác được an toàn.

## Hệ thống đã xem và phần đã lấy

| Hệ thống | Là gì | Lấy gì cho wms-mini | Chưa lấy (để sau) |
|---|---|---|---|
| **Odoo Inventory** (Python, LGPL, ERP mã nguồn mở phổ biến nhất) | Module kho của Odoo | **Ghi sổ kép cho kho**: mọi biến động là một *move* từ vị trí A sang vị trí B. Nhập, xuất, hủy, kiểm kê đều đi qua **vị trí ảo** (Nhà cung cấp, Khách hàng, Sản xuất, Chênh lệch kiểm kê, Hủy). Tồn thật = tổng *quant* ở vị trí nội bộ. Chiến lược lấy hàng FIFO/FEFO. | Giữ chỗ hàng (reserved qty), route/rule nhiều bước (pick → pack → ship), định giá kho |
| **ERPNext** (Frappe, GPL) | ERP có module Stock mạnh | **Sổ kho chỉ ghi thêm** (Stock Ledger Entry không bao giờ sửa) + bảng số dư làm cache (Bin). Sai thì làm chứng từ đảo, không sửa dòng cũ. Có ngày hạch toán (posting date). | Định giá FIFO theo hàng đợi [qty, rate], chạy lại giá khi có chứng từ lùi ngày (repost) |
| **OpenBoxes** (Grails/Java) | Quản lý chuỗi cung ứng y tế | **Lot và hạn dùng là dữ liệu bắt buộc**, xuất theo hạn dùng (FEFO), báo cáo lô sắp hết hạn. | Đa kho, đơn đặt hàng, yêu cầu chuyển kho |
| **InvenTree** (Django) | Quản lý tồn kho, linh kiện | **Lịch sử theo từng lot/item** (stock tracking) → tool `trace_lot`. API rõ ràng, có plugin. | Serial number, BOM, build order |
| **myWMS / OpenWMS.org** (Java) | WMS cổ điển | Khái niệm vị trí và đơn vị vận chuyển (pallet, LPN) | Hierarchy vị trí, pallet, putaway |
| **SAP EWM, Manhattan** (thương mại, chỉ tham khảo khái niệm) | WMS doanh nghiệp lớn | Ngôn ngữ chung: putaway/picking strategy, handling unit, wave picking | Toàn bộ, quá lớn cho MVP |

> Lưu ý: số sao GitHub thay đổi liên tục nên tài liệu này không ghi. Mở trang GitHub của từng dự án để xem số liệu hiện tại.

## MCP

- SDK chính thức `@modelcontextprotocol/server` **v2** (2.6.0): `registerTool(name, { inputSchema: z.object(...), annotations }, handler)`, chạy qua `serveStdio(factory)`, test trong cùng process bằng `InMemoryTransport.createLinkedPair()`.
- Annotations `readOnlyHint` / `destructiveHint` chỉ là gợi ý cho client và **không chặn gì cả**. An toàn thật phải nằm ở server: server không có tool ghi sổ.
- stdout là kênh giao thức nên log chỉ được ghi ra stderr.

## Quyết định thiết kế rút ra

1. **AI không bao giờ ghi sổ.** Tool chỉ tạo phiếu DRAFT, người xác nhận qua CLI hoặc UI (giống bước duyệt chứng từ).
2. **AI không chọn lot.** Rule engine (`src/core/allocate.ts`, hàm thuần) chọn theo FEFO/FIFO. AI chỉ hiểu yêu cầu và gọi đúng tool.
3. **Luật cứng nằm ở lúc xác nhận**, trong cùng transaction: kỳ đã khóa, lot hết hạn không được xuất cho sản xuất hoặc khách, tồn vật lý không âm. Hai phiếu nháp tranh nhau cùng một lot thì phiếu xác nhận sau bị chặn.
4. **Đo được**: bất biến kiểm bằng SQL (ghi sổ kép cân bằng, sổ và cache khớp) cộng bộ kịch bản AI có đáp án.

## Nguồn

- Odoo double-entry inventory: https://odoo-users.readthedocs.io/en/stable/inventory/overview/concepts/double-entry.html
- Odoo inventory adjustments (vị trí ảo): https://www.odoo.com/documentation/17.0/applications/inventory_and_mrp/inventory/warehouses_storage/inventory_management.html
- ERPNext FIFO và moving average: https://docs.frappe.io/erpnext/item-valuation-fifo-and-moving-average
- ERPNext stock valuation & reposting: https://www.greptile.com/grepository/frappe/erpnext/docs/stock-valuation-and-reposting
- ERPNext inventory (DeepWiki): https://deepwiki.com/frappe/erpnext/5-inventory-management
- Danh sách WMS mã nguồn mở: https://theretailexec.com/tools/best-open-source-warehouse-management-system/ , https://www.selecthub.com/warehouse-management/open-source-warehouse-management-software
- MCP TypeScript SDK v2: https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-server , https://ts.sdk.modelcontextprotocol.io/v2/servers/tools
