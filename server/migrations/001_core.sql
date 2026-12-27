-- Restaurant MGM core schema (3NF).
-- Entities taken from Restaurant_MGM_Normalization.pdf keep their names:
-- customer, staff, dining_table, orders, menu_item, order_detail, payment.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------- Configuration ----------
CREATE TABLE app_setting (
  key         text PRIMARY KEY,
  value       text NOT NULL,
  description text NOT NULL
);
CREATE TABLE fx_rate (
  rate_date   date PRIMARY KEY,
  khr_per_usd integer NOT NULL CHECK (khr_per_usd BETWEEN 1000 AND 20000)
);
CREATE TABLE branch (
  branch_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name      text NOT NULL UNIQUE,
  address   text NOT NULL,
  phone     text NOT NULL,
  vat_tin   text NOT NULL
);

-- ---------- Staff, users and security ----------
CREATE TABLE staff (
  staff_id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_code    text NOT NULL UNIQUE,
  staff_name    text NOT NULL,
  gender        text NOT NULL CHECK (gender IN ('Female','Male','Other')),
  phone         text NOT NULL,
  address       text NOT NULL DEFAULT '',
  hire_date     date NOT NULL,
  base_salary   numeric(10,2) NOT NULL CHECK (base_salary >= 0),
  nssf_enrolled boolean NOT NULL DEFAULT false,
  nssf_number   text,
  is_active     boolean NOT NULL DEFAULT true,
  branch_id     integer NOT NULL REFERENCES branch
);
CREATE TABLE job_position (position_name text PRIMARY KEY);
INSERT INTO job_position VALUES ('Admin'),('Manager'),('Cashier'),('Waiter'),('Chef'),
  ('Kitchen Helper'),('Bartender'),('Cleaner'),('Delivery');
CREATE TABLE staff_position (
  staff_id      integer REFERENCES staff ON DELETE CASCADE,
  position_name text REFERENCES job_position,
  PRIMARY KEY (staff_id, position_name)
);

CREATE TABLE customer (
  customer_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_code text NOT NULL UNIQUE,
  customer_name text NOT NULL,
  phone         text NOT NULL UNIQUE,
  telegram      text,
  email         text,
  birth_date    date,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE SEQUENCE customer_code_seq;
CREATE TABLE membership_tier (
  tier_name    text PRIMARY KEY,
  min_spend    numeric(12,2) NOT NULL UNIQUE,
  discount_pct numeric(5,2) NOT NULL CHECK (discount_pct BETWEEN 0 AND 100)
);
INSERT INTO membership_tier VALUES ('Member',0,0),('Silver',100,3),('Gold',300,5),('VIP',1000,10);

CREATE TABLE role (role_name text PRIMARY KEY, description text NOT NULL);
CREATE TABLE permission (
  permission_code text PRIMARY KEY,
  module          text NOT NULL,
  description     text NOT NULL
);
CREATE TABLE role_permission (
  role_name       text REFERENCES role ON DELETE CASCADE,
  permission_code text REFERENCES permission ON DELETE CASCADE,
  PRIMARY KEY (role_name, permission_code)
);
CREATE TABLE user_account (
  user_id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username        text NOT NULL UNIQUE CHECK (username = lower(username)),
  password_hash   text NOT NULL,
  pin_hash        text,
  staff_id        integer UNIQUE REFERENCES staff,
  customer_id     integer UNIQUE REFERENCES customer,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(staff_id, customer_id) = 1)
);
CREATE TABLE user_role (
  user_id   integer REFERENCES user_account ON DELETE CASCADE,
  role_name text REFERENCES role,
  PRIMARY KEY (user_id, role_name)
);
CREATE TABLE user_session (
  token_hash text PRIMARY KEY,
  user_id    integer NOT NULL REFERENCES user_account ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE TABLE login_history (
  login_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username   text NOT NULL,
  user_id    integer REFERENCES user_account,
  method     text NOT NULL CHECK (method IN ('Password','PIN')),
  success    boolean NOT NULL,
  ip_address text NOT NULL,
  device     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE audit_log (
  audit_id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     integer REFERENCES user_account,
  approved_by integer REFERENCES user_account,
  action      text NOT NULL,
  entity      text NOT NULL,
  entity_id   text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}',
  ip_address  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log (created_at DESC);
CREATE INDEX ON audit_log (entity, entity_id);
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ---------- Tables and zones ----------
CREATE TABLE zone (
  zone_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  branch_id integer NOT NULL REFERENCES branch,
  zone_name text NOT NULL,
  UNIQUE (branch_id, zone_name)
);
CREATE TABLE dining_table (
  table_no     text PRIMARY KEY,
  zone_id      integer NOT NULL REFERENCES zone,
  capacity     integer NOT NULL CHECK (capacity > 0),
  table_type   text NOT NULL CHECK (table_type IN ('Standard','Booth','Round Table','Private Room')),
  table_status text NOT NULL DEFAULT 'Available' CHECK (table_status IN
    ('Available','Reserved','Occupied','Waiting for Bill','Cleaning','Out of Service')),
  min_spend    numeric(10,2) NOT NULL DEFAULT 0 CHECK (min_spend >= 0),
  room_charge  numeric(10,2) NOT NULL DEFAULT 0 CHECK (room_charge >= 0),
  qr_token     text NOT NULL UNIQUE,
  merged_into  text REFERENCES dining_table CHECK (merged_into <> table_no)
);

-- ---------- Menu ----------
CREATE TABLE kitchen_station (station_name text PRIMARY KEY);
INSERT INTO kitchen_station VALUES ('Hot'),('Cold'),('Grill'),('Bar');
CREATE TABLE menu_category (
  category_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  category_name text NOT NULL UNIQUE,
  sort_order    integer NOT NULL DEFAULT 0
);
CREATE TABLE menu_item (
  menu_item_id  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_code     text NOT NULL UNIQUE,
  item_name     text NOT NULL UNIQUE,
  category_id   integer NOT NULL REFERENCES menu_category,
  station_name  text NOT NULL REFERENCES kitchen_station,
  unit_price    numeric(10,2) NOT NULL CHECK (unit_price > 0),
  description   text NOT NULL DEFAULT '',
  photo_url     text,
  prep_minutes  integer NOT NULL DEFAULT 10 CHECK (prep_minutes BETWEEN 1 AND 240),
  status        text NOT NULL DEFAULT 'Available' CHECK (status IN ('Available','Sold Out','Inactive','Seasonal')),
  season_start  date,
  season_end    date,
  out_of_stock  boolean NOT NULL DEFAULT false, -- set by the stock engine
  CHECK (status <> 'Seasonal' OR (season_start IS NOT NULL AND season_end >= season_start))
);
CREATE TABLE menu_option (
  option_id    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  menu_item_id integer NOT NULL REFERENCES menu_item ON DELETE CASCADE,
  group_name   text NOT NULL,
  option_name  text NOT NULL,
  price_delta  numeric(10,2) NOT NULL DEFAULT 0 CHECK (price_delta >= 0),
  is_multi     boolean NOT NULL DEFAULT false, -- add-ons allow many choices; size/spice allow one
  is_active    boolean NOT NULL DEFAULT true,
  UNIQUE (menu_item_id, group_name, option_name)
);

-- ---------- Inventory ----------
CREATE TABLE supplier (
  supplier_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  supplier_name text NOT NULL UNIQUE,
  phone         text NOT NULL,
  supplies      text NOT NULL DEFAULT ''
);
CREATE TABLE ingredient (
  ingredient_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ingredient_name text NOT NULL UNIQUE,
  unit            text NOT NULL CHECK (unit IN ('kg','g','liter','ml','bottle','can','case','piece')),
  min_level       numeric(12,3) NOT NULL DEFAULT 0 CHECK (min_level >= 0)
);
CREATE TABLE recipe (
  menu_item_id  integer REFERENCES menu_item ON DELETE CASCADE,
  ingredient_id integer REFERENCES ingredient,
  qty           numeric(12,4) NOT NULL CHECK (qty > 0),
  PRIMARY KEY (menu_item_id, ingredient_id)
);
CREATE TABLE purchase_order (
  po_id       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  po_no       text NOT NULL UNIQUE,
  supplier_id integer NOT NULL REFERENCES supplier,
  status      text NOT NULL DEFAULT 'Ordered' CHECK (status IN ('Ordered','Received','Cancelled')),
  created_by  integer REFERENCES user_account,
  created_at  timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz
);
CREATE SEQUENCE po_no_seq;
CREATE TABLE purchase_order_line (
  po_id         integer REFERENCES purchase_order ON DELETE CASCADE,
  ingredient_id integer REFERENCES ingredient,
  qty           numeric(12,3) NOT NULL CHECK (qty > 0),
  unit_cost     numeric(12,4) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (po_id, ingredient_id)
);
CREATE TABLE supplier_payment (
  supplier_payment_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  po_id      integer NOT NULL REFERENCES purchase_order,
  amount     numeric(12,2) NOT NULL CHECK (amount > 0),
  paid_by    integer REFERENCES user_account,
  paid_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE stock_batch (
  batch_id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ingredient_id integer NOT NULL REFERENCES ingredient,
  po_id         integer REFERENCES purchase_order,
  qty_remaining numeric(14,4) NOT NULL CHECK (qty_remaining >= 0),
  unit_cost     numeric(12,4) NOT NULL CHECK (unit_cost >= 0),
  expiry_date   date,
  received_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON stock_batch (ingredient_id, expiry_date);

-- ---------- Promotions ----------
CREATE TABLE payment_method (
  method_name text PRIMARY KEY,
  is_cash     boolean NOT NULL DEFAULT false,
  shows_khqr  boolean NOT NULL DEFAULT false
);
INSERT INTO payment_method VALUES ('Cash',true,false),('Credit/Debit Card',false,false),
  ('KHQR (Bakong)',false,true),('ABA Pay',false,true),('ACLEDA Mobile',false,true),
  ('Wing',false,true),('TrueMoney',false,true),('Pi Pay',false,false),('Reservation Deposit',false,false);
CREATE TABLE promotion (
  promotion_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  promotion_name text NOT NULL UNIQUE,
  promo_type     text NOT NULL CHECK (promo_type IN ('Percentage','Amount','Buy 1 Get 1','Happy Hour')),
  value          numeric(10,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  coupon_code    text UNIQUE CHECK (coupon_code = upper(coupon_code)),
  min_spend      numeric(10,2) NOT NULL DEFAULT 0 CHECK (min_spend >= 0),
  start_date     date NOT NULL,
  end_date       date NOT NULL,
  start_time     time NOT NULL DEFAULT '00:00',
  end_time       time NOT NULL DEFAULT '23:59:59',
  category_id    integer REFERENCES menu_category,
  menu_item_id   integer REFERENCES menu_item,
  method_name    text REFERENCES payment_method,
  is_stackable   boolean NOT NULL DEFAULT false,
  is_active      boolean NOT NULL DEFAULT true,
  CHECK (end_date >= start_date),
  CHECK (end_time > start_time),
  CHECK (promo_type NOT IN ('Percentage','Happy Hour') OR value BETWEEN 0.01 AND 100),
  CHECK (promo_type <> 'Amount' OR value > 0)
);
CREATE TABLE promotion_day (
  promotion_id integer REFERENCES promotion ON DELETE CASCADE,
  weekday      smallint CHECK (weekday BETWEEN 0 AND 6), -- 0 = Sunday
  PRIMARY KEY (promotion_id, weekday)
);

-- ---------- Orders ----------
CREATE SEQUENCE order_no_seq;
CREATE TABLE orders (
  order_id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_no      text NOT NULL UNIQUE,
  order_date    timestamptz NOT NULL DEFAULT now(),
  order_type    text NOT NULL CHECK (order_type IN ('Dine-in','Takeaway','Delivery')),
  source        text NOT NULL DEFAULT 'POS' CHECK (source IN
    ('POS','QR Menu','Website','Telegram','Facebook','Grab','Nham24')),
  customer_id   integer REFERENCES customer,
  table_no      text REFERENCES dining_table,
  staff_id      integer REFERENCES staff,
  guest_count   integer NOT NULL DEFAULT 1 CHECK (guest_count BETWEEN 1 AND 200),
  order_status  text NOT NULL DEFAULT 'New' CHECK (order_status IN
    ('New','Sent to Kitchen','Preparing','Ready','Served','Paid','Cancelled')),
  note          text NOT NULL DEFAULT '',
  tracking_code text NOT NULL UNIQUE,
  closed_at     timestamptz,
  CHECK ((order_type = 'Dine-in') = (table_no IS NOT NULL))
);
-- One active order per table at a time.
CREATE UNIQUE INDEX one_active_order_per_table ON orders (table_no)
  WHERE order_status NOT IN ('Paid','Cancelled');
CREATE INDEX ON orders (order_date);
CREATE INDEX ON orders (customer_id);

CREATE TABLE order_detail (
  order_detail_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id        integer NOT NULL REFERENCES orders,
  menu_item_id    integer NOT NULL REFERENCES menu_item,
  qty             integer NOT NULL CHECK (qty BETWEEN 1 AND 500),
  list_price      numeric(10,2) NOT NULL CHECK (list_price >= 0), -- price at sale time before Happy Hour
  unit_price      numeric(10,2) NOT NULL CHECK (unit_price >= 0), -- price at sale time actually charged
  amount          numeric(12,2) GENERATED ALWAYS AS (qty * unit_price) STORED,
  promotion_id    integer REFERENCES promotion,
  note            text NOT NULL DEFAULT '',
  batch_no        integer,
  status          text NOT NULL DEFAULT 'New' CHECK (status IN
    ('Pending Approval','New','Sent to Kitchen','Preparing','Ready','Served','Cancelled')),
  added_at        timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  started_at      timestamptz,
  ready_at        timestamptz,
  served_at       timestamptz
);
CREATE INDEX ON order_detail (order_id);
CREATE INDEX ON order_detail (status) WHERE status IN ('Sent to Kitchen','Preparing','Ready');
CREATE TABLE order_detail_option (
  order_detail_id integer REFERENCES order_detail ON DELETE CASCADE,
  option_id       integer REFERENCES menu_option,
  price_delta     numeric(10,2) NOT NULL,
  PRIMARY KEY (order_detail_id, option_id)
);
CREATE TABLE delivery (
  order_id        integer PRIMARY KEY REFERENCES orders,
  recipient_name  text NOT NULL,
  phone           text NOT NULL,
  address         text NOT NULL,
  delivery_fee    numeric(10,2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  rider_id        integer REFERENCES staff,
  delivery_status text NOT NULL DEFAULT 'Preparing' CHECK (delivery_status IN ('Preparing','On the Way','Delivered')),
  is_cod          boolean NOT NULL DEFAULT false,
  external_ref    text
);

CREATE TABLE stock_movement (
  movement_id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id        integer NOT NULL REFERENCES stock_batch,
  order_detail_id integer REFERENCES order_detail,
  movement_type   text NOT NULL CHECK (movement_type IN
    ('Receipt','Sale','Return','Damage','Expired','Theft','Count Difference')),
  qty             numeric(14,4) NOT NULL CHECK (qty <> 0), -- negative = stock out
  note            text NOT NULL DEFAULT '',
  created_by      integer REFERENCES user_account,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON stock_movement (order_detail_id);
CREATE INDEX ON stock_movement (created_at);

-- ---------- Reservations ----------
CREATE TABLE reservation (
  reservation_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reservation_no text NOT NULL UNIQUE,
  customer_id    integer NOT NULL REFERENCES customer,
  table_no       text NOT NULL REFERENCES dining_table,
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL,
  guest_count    integer NOT NULL CHECK (guest_count > 0),
  source         text NOT NULL CHECK (source IN ('Walk-in','Phone','Telegram','Facebook','Website')),
  note           text NOT NULL DEFAULT '',
  deposit        numeric(10,2) NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  status         text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Confirmed','Seated','Cancelled','No-show','Completed')),
  order_id       integer UNIQUE REFERENCES orders, -- set when the guests are seated
  reminded_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- The database itself makes double booking impossible.
  CONSTRAINT no_double_booking EXCLUDE USING gist
    (table_no WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (status IN ('Pending','Confirmed','Seated'))
);
CREATE SEQUENCE reservation_no_seq;

-- ---------- Billing ----------
CREATE TABLE cash_shift (
  shift_id     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      integer NOT NULL REFERENCES user_account,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  opening_usd  numeric(12,2) NOT NULL CHECK (opening_usd >= 0),
  opening_khr  integer NOT NULL CHECK (opening_khr >= 0),
  closed_at    timestamptz,
  counted_usd  numeric(12,2),
  counted_khr  integer,
  expected_usd numeric(12,2), -- frozen when the shift is closed
  expected_khr integer,
  note         text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX one_open_shift_per_user ON cash_shift (user_id) WHERE closed_at IS NULL;
CREATE SEQUENCE invoice_no_seq;
CREATE TABLE invoice (
  invoice_id     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_no     text NOT NULL UNIQUE,
  order_id       integer NOT NULL REFERENCES orders,
  label          text NOT NULL DEFAULT 'Full bill',
  subtotal       numeric(12,2) NOT NULL,
  discount       numeric(12,2) NOT NULL DEFAULT 0,
  service_charge numeric(12,2) NOT NULL DEFAULT 0,
  room_charge    numeric(12,2) NOT NULL DEFAULT 0,
  delivery_fee   numeric(12,2) NOT NULL DEFAULT 0,
  vat_rate       numeric(5,2)  NOT NULL, -- rates are frozen on the legal document
  service_rate   numeric(5,2)  NOT NULL,
  vat            numeric(12,2) NOT NULL DEFAULT 0,
  total          numeric(12,2) NOT NULL,
  khr_per_usd    integer NOT NULL,
  method_name    text REFERENCES payment_method, -- set when a promotion requires this method
  status         text NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Paid','Void','Refunded')),
  created_by     integer REFERENCES user_account,
  created_at     timestamptz NOT NULL DEFAULT now(),
  paid_at        timestamptz,
  CHECK (total = subtotal - discount + service_charge + room_charge + delivery_fee + vat AND total >= 0)
);
CREATE INDEX ON invoice (order_id);
CREATE INDEX ON invoice (paid_at);
CREATE TABLE invoice_line (
  invoice_id      integer REFERENCES invoice,
  order_detail_id integer REFERENCES order_detail,
  qty             numeric(10,3) NOT NULL,
  amount          numeric(12,2) NOT NULL,
  PRIMARY KEY (invoice_id, order_detail_id)
);
CREATE TABLE invoice_discount (
  invoice_discount_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id   integer NOT NULL REFERENCES invoice,
  promotion_id integer REFERENCES promotion,
  description  text NOT NULL,
  amount       numeric(12,2) NOT NULL CHECK (amount > 0),
  approved_by  integer REFERENCES user_account
);
CREATE TABLE payment (
  payment_id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id      integer NOT NULL REFERENCES invoice,
  shift_id        integer NOT NULL REFERENCES cash_shift,
  method_name     text NOT NULL REFERENCES payment_method,
  payment_type    text NOT NULL DEFAULT 'Payment' CHECK (payment_type IN ('Payment','Refund')),
  refund_of       integer REFERENCES payment,
  currency        text NOT NULL CHECK (currency IN ('USD','KHR')),
  tendered        numeric(14,2) NOT NULL,                -- in "currency"; negative for refunds
  amount_usd      numeric(12,2) NOT NULL,                -- part applied to the invoice
  tip_usd         numeric(10,2) NOT NULL DEFAULT 0 CHECK (tip_usd >= 0),
  change_usd      numeric(12,2) NOT NULL DEFAULT 0,
  change_khr      integer NOT NULL DEFAULT 0,
  transaction_ref text,
  status          text NOT NULL CHECK (status IN ('Pending','Successful','Failed','Refunded')),
  created_by      integer REFERENCES user_account,
  approved_by     integer REFERENCES user_account,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((payment_type = 'Refund') = (refund_of IS NOT NULL))
);
CREATE INDEX ON payment (invoice_id);
CREATE INDEX ON payment (shift_id);
-- The same bank reference can never be used twice (stops reused payment screenshots).
CREATE UNIQUE INDEX unique_transaction_ref ON payment (method_name, upper(transaction_ref))
  WHERE payment_type = 'Payment' AND status IN ('Successful','Refunded') AND transaction_ref IS NOT NULL;
CREATE TABLE loyalty_txn (
  loyalty_txn_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id    integer NOT NULL REFERENCES customer,
  invoice_id     integer REFERENCES invoice,
  points         integer NOT NULL CHECK (points <> 0),
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------- Attendance and payroll ----------
CREATE TABLE work_shift (
  shift_name text PRIMARY KEY,
  start_time time NOT NULL,
  end_time   time NOT NULL
);
INSERT INTO work_shift VALUES ('Morning','06:00','14:00'),('Afternoon','10:00','18:00'),('Evening','14:00','22:00');
CREATE TABLE staff_schedule (
  staff_id   integer REFERENCES staff,
  work_date  date,
  shift_name text NOT NULL REFERENCES work_shift,
  PRIMARY KEY (staff_id, work_date)
);
CREATE TABLE attendance (
  staff_id  integer REFERENCES staff,
  work_date date,
  check_in  timestamptz NOT NULL,
  check_out timestamptz,
  PRIMARY KEY (staff_id, work_date),
  CHECK (check_out > check_in)
);
CREATE TABLE leave_request (
  leave_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id   integer NOT NULL REFERENCES staff,
  leave_type text NOT NULL CHECK (leave_type IN ('Annual','Sick','Special','Unpaid')),
  from_date  date NOT NULL,
  to_date    date NOT NULL,
  reason     text NOT NULL DEFAULT '',
  status     text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Approved','Rejected')),
  decided_by integer REFERENCES user_account,
  CHECK (to_date >= from_date)
);
CREATE TABLE payroll (
  payroll_month date PRIMARY KEY CHECK (extract(day FROM payroll_month) = 1),
  status        text NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Finalized')),
  khr_per_usd   integer NOT NULL
);
CREATE TABLE payslip (
  payroll_month       date REFERENCES payroll ON DELETE CASCADE,
  staff_id            integer REFERENCES staff,
  base_salary         numeric(10,2) NOT NULL,
  overtime_hours      numeric(8,2) NOT NULL DEFAULT 0,
  overtime_pay        numeric(10,2) NOT NULL DEFAULT 0,
  bonus               numeric(10,2) NOT NULL DEFAULT 0 CHECK (bonus >= 0),
  tip                 numeric(10,2) NOT NULL DEFAULT 0,
  late_deduction      numeric(10,2) NOT NULL DEFAULT 0,
  absence_deduction   numeric(10,2) NOT NULL DEFAULT 0,
  nssf_employee       numeric(10,2) NOT NULL DEFAULT 0,
  nssf_employer       numeric(10,2) NOT NULL DEFAULT 0, -- employer cost, not deducted from pay
  other_deduction     numeric(10,2) NOT NULL DEFAULT 0 CHECK (other_deduction >= 0),
  -- NetSalary = BaseSalary + OvertimePay + Bonus + Tip - Deductions
  net_salary          numeric(10,2) GENERATED ALWAYS AS (base_salary + overtime_pay + bonus + tip
    - late_deduction - absence_deduction - nssf_employee - other_deduction) STORED,
  PRIMARY KEY (payroll_month, staff_id)
);

-- ---------- Notifications ----------
CREATE TABLE notification (
  notification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind       text NOT NULL,
  message    text NOT NULL,
  dedupe_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- Views: derived facts are computed, never stored ----------
CREATE VIEW ingredient_stock AS
  SELECT i.ingredient_id, i.ingredient_name, i.unit, i.min_level,
    coalesce(sum(b.qty_remaining) FILTER (WHERE b.expiry_date IS NULL OR b.expiry_date >= current_date), 0) AS on_hand,
    coalesce(sum(b.qty_remaining) FILTER (WHERE b.expiry_date < current_date), 0) AS expired_qty,
    coalesce(sum(b.qty_remaining * b.unit_cost) / nullif(sum(b.qty_remaining), 0),
      (SELECT unit_cost FROM stock_batch x WHERE x.ingredient_id = i.ingredient_id ORDER BY received_at DESC LIMIT 1), 0) AS avg_cost,
    min(b.expiry_date) FILTER (WHERE b.qty_remaining > 0) AS next_expiry
  FROM ingredient i LEFT JOIN stock_batch b USING (ingredient_id) GROUP BY i.ingredient_id;

CREATE VIEW menu_item_cost AS
  SELECT m.menu_item_id, coalesce(sum(r.qty * s.avg_cost), 0) AS food_cost,
    round(coalesce(sum(r.qty * s.avg_cost), 0) / m.unit_price * 100, 1) AS food_cost_pct
  FROM menu_item m LEFT JOIN recipe r USING (menu_item_id) LEFT JOIN ingredient_stock s USING (ingredient_id)
  GROUP BY m.menu_item_id;

CREATE VIEW customer_summary AS
  SELECT c.*, s.total_spent, s.order_count, p.points, t.tier_name, t.discount_pct
  FROM customer c
  CROSS JOIN LATERAL (SELECT coalesce(sum(i.total), 0) AS total_spent, count(DISTINCT o.order_id)::int AS order_count
    FROM orders o JOIN invoice i USING (order_id) WHERE o.customer_id = c.customer_id AND i.status = 'Paid') s
  CROSS JOIN LATERAL (SELECT coalesce(sum(points), 0)::int AS points FROM loyalty_txn l WHERE l.customer_id = c.customer_id) p
  CROSS JOIN LATERAL (SELECT * FROM membership_tier m WHERE m.min_spend <= s.total_spent ORDER BY min_spend DESC LIMIT 1) t;

-- One row per sale (+1) and per refund (-1), dated when the money moved. Every sales report reads this.
CREATE VIEW sales_entry AS
  SELECT i.invoice_id, i.order_id, 1 AS sign, i.paid_at AS entry_at FROM invoice i WHERE i.status IN ('Paid','Refunded')
  UNION ALL
  SELECT i.invoice_id, i.order_id, -1, max(p.created_at) FROM invoice i JOIN payment p USING (invoice_id)
  WHERE i.status = 'Refunded' AND p.payment_type = 'Refund' GROUP BY i.invoice_id;

CREATE VIEW attendance_detail AS
  SELECT a.staff_id, a.work_date, a.check_in, a.check_out, s.shift_name,
    greatest(0, floor(extract(epoch FROM a.check_in - (a.work_date + w.start_time)::timestamptz) / 60))::int AS late_minutes,
    greatest(0, floor(extract(epoch FROM a.check_out - (a.work_date + w.end_time)::timestamptz) / 60))::int AS overtime_minutes
  FROM attendance a LEFT JOIN staff_schedule s USING (staff_id, work_date) LEFT JOIN work_shift w USING (shift_name);

-- The exact 3NF OrderDetail(OrderID, MenuItemID, Qty, Amount) relation from the assignment.
CREATE VIEW order_detail_3nf AS
  SELECT o.order_no AS order_id, m.item_code AS menu_item_id, sum(d.qty)::int AS qty, sum(d.amount) AS amount
  FROM order_detail d JOIN orders o USING (order_id) JOIN menu_item m USING (menu_item_id)
  WHERE d.status <> 'Cancelled' GROUP BY o.order_no, m.item_code;
