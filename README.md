# 🏨 Kelany Hotel Management System v3

**نظام كيلاني لإدارة الفنادق** — Enterprise-grade Hotel PMS + ERP  
Full-stack Arabic-first bilingual PWA | Node.js + React + SQLite

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Start development (Vite on :5173 + API server on :3001)
npm run dev

# 3. Run production build
npm run build

# 4. Start production server only (serves both API and built frontend)
node server/index.ts
```

Open **http://localhost:5173** (dev) or **http://localhost:3001** (production).

---

## Demo Accounts (13 roles)

| Username | Password | Role | Arabic |
|----------|----------|------|--------|
| `manager` | `Kelany@2026` | General Manager | مدير عام |
| `frontdesk1` | `Kelany@2026` | Front Desk Agent | موظف استقبال |
| `frontdesk2` | `Kelany@2026` | Front Desk Agent | موظف استقبال |
| `cashier` | `Kelany@2026` | Cashier | أمين الصندوق |
| `accountant` | `Kelany@2026` | Accountant | محاسب |
| `finance_mgr` | `Kelany@2026` | Finance Manager | مدير مالي |
| `housekeeping` | `Kelany@2026` | Housekeeping Supervisor | مشرف نظافة |
| `maintenance` | `Kelany@2026` | Maintenance Technician | فني صيانة |
| `fb_cashier` | `Kelany@2026` | F&B Cashier | كاشير مطعم |
| `inventory_mgr` | `Kelany@2026` | Inventory Manager | مدير مخازن |
| `hr_officer` | `Kelany@2026` | HR Officer | موظف موارد بشرية |
| `security` | `Kelany@2026` | Security | أمن |
| `admin` | `Kelany@2026` | System Admin | مدير النظام |

---

## Architecture

```
kelany-v3/
├── server/                    # Node.js (ESM) Express API server
│   ├── index.ts               # App factory + HTTP entrypoint
│   ├── ws.ts                  # WebSocket real-time broadcast
│   ├── middleware/
│   │   └── auth.ts            # JWT auth, RBAC, audit log, notifications
│   ├── db/
│   │   ├── connection.ts      # SQLite init, migrations, withTransaction
│   │   ├── seed.ts            # Full demo dataset (13 users, rooms, COA, etc.)
│   │   └── migrations/
│   │       └── index.ts       # All schema migrations
│   ├── services/
│   │   ├── accountingService.ts    # Double-entry GL, trial balance, statements
│   │   ├── approvalService.ts      # Approval workflow with SOD & side effects
│   │   ├── reservationService.ts   # Booking engine, overlap prevention, pricing
│   │   ├── ocrService.ts           # Tesseract.js OCR with MRZ + Arabic ID parsing
│   │   └── inventoryService.ts     # FIFO avg-cost stock movements
│   └── routes/
│       ├── authRoutes.ts       # Auth, dashboard, users, settings, audit
│       ├── pmsRoutes.ts        # Rooms, guests, OCR, reservations, calendar
│       ├── financeRoutes.ts    # Payments, COA, journals, cash, reconciliation
│       └── operationsRoutes.ts # F&B, Laundry, Tours, Inventory, HR, Reports
├── src/                       # React 19 + TypeScript + Vite + Tailwind CSS
│   ├── App.tsx                # Root app, auth boot, WS real-time, PWA install
│   ├── main.tsx               # React root render
│   ├── types.ts               # TypeScript interfaces
│   ├── i18n.ts                # Arabic/English translations, fmtMoney()
│   ├── lib/api.ts             # apiFetch() with offline blocking + idempotency
│   ├── components/
│   │   ├── Layout.tsx         # Sidebar nav, header, offline banner, mobile drawer
│   │   └── PrintModal.tsx     # Official print/PDF modal with hotel letterhead
│   └── pages/
│       ├── LoginPage.tsx           # Login + 13 quick-role buttons
│       ├── DashboardPage.tsx       # Live KPIs, pending approvals, cash balances
│       ├── ReservationsPage.tsx    # Multi-room booking, folio, check-in/out
│       ├── CalendarPage.tsx        # Drag-and-drop Gantt-style occupancy calendar
│       ├── FrontDeskPage.tsx       # Arrivals/departures boards, shift handover
│       ├── RoomsPage.tsx           # Room grid, status management
│       ├── GuestsPage.tsx          # Guest CRM, merge duplicates, notes
│       ├── OcrPage.tsx             # OCR scan, human review gate, PII control
│       ├── ApprovalsPage.tsx       # Approval center, SOD enforcement
│       ├── AccountingPage.tsx      # Journals, TB, Income Statement, COA
│       ├── CashPage.tsx            # Cash boxes, transfers, reconciliation
│       ├── InventoryPage.tsx       # Stock balances, movements, POs
│       ├── DepartmentsPages.tsx    # F&B POS, Laundry, Tours
│       └── OperationsAdminPages.tsx # Housekeeping, Maintenance, HR, Reports, Admin
├── tests/
│   └── e2e_acceptance.test.ts # 5 acceptance test suites (Node built-in test runner)
├── public/
│   ├── icon.svg               # PWA icon (SVG)
│   ├── icon-192.png           # PWA icon 192×192
│   └── icon-512.png           # PWA icon 512×512
├── data/                      # SQLite database files (gitignored)
├── uploads/                   # OCR document images (gitignored)
├── vite.config.ts             # Vite + PWA + Tailwind config, proxy to :3001
├── tsconfig.json              # TypeScript config (ESM + Node 22+)
├── package.json               # Scripts: dev, build, test, start
└── .env                       # Environment variables
```

---

## Key Business Rules

### Approval Workflow

All financial operations start in **Pending** state and require manager approval:

1. **Cashier records payment** → Status: `PENDING_APPROVAL`
2. **Guest account shows debt** (payment not yet credited)
3. **Manager approves** → Atomically: credits guest account, posts GL journal, updates cash box, issues receipt
4. **Manager rejects** → Must give reason; debt preserved; employee can re-submit

Operations requiring approval (configurable per role/limit):
- Payments & receipts
- Refunds
- Exceptional discounts
- Invoice cancellation
- Price changes after confirmation
- Expenses above threshold
- Cash box adjustments

### Separation of Duties (SOD)
When `enable_separation_of_duties = 1`:
- Same user **cannot approve their own requests** (returns `403 SOD_VIOLATION`)
- Card payment approval ≠ bank credit; explicit **gateway settlement** step required

### Card Payment Flow
```
Cashier records → PENDING_APPROVAL
  ↓ Manager approves
Posted to CARD_CLEARING account (not bank)
  ↓ Finance Manager settles gateway
Funds moved CARD_CLEARING → BANK_ACCOUNT
```

### Double-Entry Accounting
- Every financial event produces balanced journal entries
- Unbalanced journals rejected with `400 UNBALANCED_JOURNAL`
- All journals are reversible (creates equal-and-opposite entry)
- Chart of Accounts with role codes (`CASH_MAIN`, `CARD_CLEARING`, `EXP_PAYROLL`, etc.)

### OCR Human Review Policy
- All scanned ID/Passport documents get status `PENDING_REVIEW` regardless of confidence
- Human must explicitly approve before PII is linked to guest record
- Audit log records who scanned, who reviewed, and who approved

### Offline Safety
- All non-GET mutations return `OFFLINE_BLOCKED` error when `navigator.onLine === false`
- Financial operations never confirmed without server response
- Calendar drag-and-drop uses optimistic update with server-confirmed rollback

### Idempotency
- All POST endpoints creating financial records accept `Idempotency-Key` header
- Replaying same key returns cached response without duplicate creation

### Concurrency
- SQLite WAL mode + `withTransaction` serialized writes
- Only 1 of N concurrent booking requests for same room/dates succeeds

---

## API Endpoints Summary

### Authentication
- `POST /api/auth/login` — Login with username/password
- `POST /api/auth/logout` — Revoke session token
- `GET /api/auth/me` — Current user profile

### PMS (Property Management)
- `GET/POST /api/pms/rooms` — Room list and creation
- `GET /api/pms/availability` — Available rooms for date range
- `GET/POST /api/pms/bookings` — Booking list and creation
- `POST /api/pms/bookings/:id/checkin` — Check in a stay
- `POST /api/pms/bookings/:id/checkout` — Check out a stay
- `GET /api/pms/calendar` — Occupancy calendar data
- `GET/POST /api/pms/guests` — Guest CRM
- `POST /api/pms/ocr/scan` — OCR document scan
- `POST /api/pms/ocr/:id/review` — Human review/approve OCR result

### Finance
- `POST /api/finance/payments` — Record payment (creates pending approval)
- `GET/POST /api/finance/approvals` — Approval center
- `POST /api/finance/approvals/:id/decide` — Approve or reject
- `GET /api/finance/trial-balance` — Trial balance
- `GET /api/finance/statements` — Financial statements
- `GET/POST /api/finance/journals` — Journal entries

### Operations
- `POST /api/ops/fb/orders` — F&B order (deducts inventory)
- `POST /api/ops/laundry/orders` — Laundry order
- `POST /api/ops/inventory/movements` — Stock movement
- `GET /api/ops/reports/summary` — Management reports
- `GET /api/ops/reports/export` — Excel report export

---

## Running Tests

```bash
# Run all 5 acceptance test suites
npm test

# Tests cover:
# 1. Multi-room booking, overlap prevention, concurrency, booking groups
# 2. Check-in/out, stay modification, F&B stock deduction, Laundry & Tours  
# 3. Approval workflow: Pending → Approved once → Card Gateway → Rejected
# 4. OCR pipeline, human review gate, PII protection, Guest Merge
# 5. Accounting balance enforcement, reversal, Inventory, Cash, Reports, WS & PWA
```

---

## PWA Installation

The app is a full PWA and can be installed as a native-like app:

- **Desktop (Chrome/Edge)**: Click the install icon in the address bar
- **Android**: "Add to Home Screen" from browser menu  
- **iOS**: Share → "Add to Home Screen" in Safari

App name: **Kelany** | Theme: dark slate | Language: Arabic RTL (default)

---

## Environment Variables (`.env`)

```env
PORT=3001
NODE_ENV=development
JWT_SECRET=kelany-secret-change-in-production-2026
DATABASE_PATH=./data/kelany-dev.db
UPLOAD_DIR=./uploads
SEED_DATABASE=true
```

> **⚠️ Security:** Change `JWT_SECRET` to a strong random value in production. Never commit `.env` to version control.

---

## Production Deployment Checklist

- [ ] Set strong `JWT_SECRET` (32+ random bytes)
- [ ] Set `NODE_ENV=production`
- [ ] Configure persistent `DATABASE_PATH` with daily backups
- [ ] Enable HTTPS (required for PWA service worker + camera OCR on mobile)
- [ ] Configure reverse proxy (nginx/caddy) with gzip compression
- [ ] Set up automated database backups (`POST /api/admin/backup`)
- [ ] Review and tighten RBAC permissions per hotel policy
- [ ] Set `enable_separation_of_duties = 1` in property settings
- [ ] Configure OCR approval limits and financial thresholds
- [ ] Remove seed data or change all default passwords

---

## Technology Stack

| Layer | Technology |
|-------|-----------|
| Frontend Framework | React 19 + TypeScript |
| Build Tool | Vite 6 + PWA Plugin (Workbox) |
| Styling | Tailwind CSS v4 |
| Backend Runtime | Node.js 22+ (ESM) |
| Backend Framework | Express 5 |
| Database | SQLite (node:sqlite, no ORM) |
| Real-time | WebSocket (ws library) |
| OCR | Tesseract.js (Arabic + English) |
| Auth | JWT (jose) + bcrypt |
| Test Runner | Node.js built-in test runner |
| Excel Export | ExcelJS |

---

*Built as a production-ready system following enterprise HMS standards — no stubs, no fake data, no shortcuts.*
