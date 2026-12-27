# Database design

PostgreSQL 17. The full schema is in `server/migrations/001_core.sql`.

## From the normalization document to the system

| 3NF relation in the document | Table | What was added |
|---|---|---|
| Customer(CustomerID, CustomerName, Phone) | `customer` | Telegram, email, birth date. `customer_code` holds C001 |
| Staff(StaffID, StaffName) | `staff` | Contact, salary, NSSF. `staff_code` holds ST01 |
| DiningTable(TableNo, Capacity, TableStatus) | `dining_table` | Zone, type, minimum spend. `table_no` stays the primary key |
| Orders(OrderID, OrderDate, CustomerID, TableNo, StaffID, PaymentMethod) | `orders` | Type, source, status. `order_no` holds ORD00001 |
| MenuItem(MenuItemID, ItemName, Category, UnitPrice) | `menu_item` | Category became `menu_category`. `item_code` holds M001 |
| OrderDetail(OrderID, MenuItemID, Qty, Amount) | `order_detail` | See below |

Two relations had to change to support the analysis document:

- **PaymentMethod moved from Orders to `payment`.** One bill can be split and paid with several methods, so the method depends on the payment, not on the order.
- **OrderDetail has its own key.** The same dish can be ordered twice in one order with different options, notes or kitchen batches, so (OrderID, MenuItemID) is no longer unique. The view `order_detail_3nf` returns the document's exact relation:

```sql
SELECT * FROM order_detail_3nf WHERE order_id = 'ORD00001';
```

## Core relationships

```mermaid
erDiagram
  customer ||--o{ orders : places
  staff ||--o{ orders : serves
  dining_table ||--o{ orders : seats
  zone ||--o{ dining_table : contains
  orders ||--|{ order_detail : has
  menu_item ||--o{ order_detail : "sold as"
  menu_category ||--o{ menu_item : groups
  menu_item ||--o{ recipe : uses
  ingredient ||--o{ recipe : "used in"
  ingredient ||--o{ stock_batch : "stored as"
  stock_batch ||--o{ stock_movement : changes
  order_detail ||--o{ stock_movement : consumes
  orders ||--o{ invoice : "billed by"
  invoice ||--|{ invoice_line : lists
  invoice ||--o{ payment : "paid by"
  payment_method ||--o{ payment : with
  cash_shift ||--o{ payment : collects
  customer ||--o{ reservation : books
  dining_table ||--o{ reservation : holds
  staff ||--o{ attendance : records
  staff ||--o{ payslip : earns
```

## Normalization choices

- **Many-to-many facts have their own tables:** `recipe`, `staff_position`, `user_role`, `role_permission`, `promotion_day`, `order_detail_option`.
- **Derived facts are views, not columns:** stock on hand, average cost, food cost %, member tier, points, late minutes. They cannot become inconsistent.
- **Deliberate snapshots:** the price on `order_detail`, and the rates and totals on `invoice` and `payslip`. A bill must not change when the menu price or VAT rate changes later, so these are facts about that date, not duplicates.

## Rules enforced by the database

| Rule | How |
|---|---|
| One active order per table | Partial unique index |
| No double booking | Exclusion constraint on table and time range |
| Stock is never negative | Check constraint, plus row locks |
| A bank reference is used once | Partial unique index |
| One open shift per cashier | Partial unique index |
| Invoice total equals its parts | Check constraint |
| Net salary and line amounts | Generated columns |
| Audit log is append-only | Trigger |
