import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import { getDb, withTransaction } from './connection';
import { config } from '../config/env';
import { logger } from '../logging/logger';

interface Migration {
  id: string;
  name: string;
  requiresForeignKeysOff?: boolean;
  up: (db: Database.Database) => void;
}

const MIGRATIONS: Migration[] = [
  {
    id: '001',
    name: 'initial_ppob_schema',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS customers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_code TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'SUSPENDED')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_identities (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          platform TEXT NOT NULL CHECK(platform IN ('WHATSAPP', 'TELEGRAM', 'DASHBOARD')),
          platform_user_id TEXT NOT NULL,
          platform_username TEXT,
          linked_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(platform, platform_user_id),
          UNIQUE(customer_id, platform)
        );
        CREATE INDEX IF NOT EXISTS idx_customer_identities_customer ON customer_identities(customer_id);

        CREATE TABLE IF NOT EXISTS account_link_codes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code_hash TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
          source_platform TEXT NOT NULL CHECK(source_platform IN ('WHATSAPP', 'TELEGRAM')),
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          expires_at TEXT NOT NULL,
          used_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_account_link_codes_expires ON account_link_codes(expires_at);

        CREATE TABLE IF NOT EXISTS cooldowns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
          until_at TEXT NOT NULL,
          reason TEXT NOT NULL,
          transaction_id TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS admins (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('OWNER', 'ADMIN', 'OPERATOR')),
          permissions_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'DISABLED')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS admin_identities (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
          platform TEXT NOT NULL CHECK(platform IN ('WHATSAPP', 'TELEGRAM', 'DASHBOARD')),
          platform_user_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(platform, platform_user_id)
        );

        CREATE TABLE IF NOT EXISTS categories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          slug TEXT NOT NULL UNIQUE,
          margin_type TEXT CHECK(margin_type IN ('FIXED', 'PERCENT')),
          margin_value REAL,
          status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'INACTIVE')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS products (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sku TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
          brand TEXT,
          type TEXT,
          supplier_price INTEGER NOT NULL CHECK(supplier_price >= 0),
          selling_price INTEGER NOT NULL CHECK(selling_price >= 0),
          margin_type TEXT CHECK(margin_type IN ('FIXED', 'PERCENT')),
          margin_value REAL,
          status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'INACTIVE')),
          is_available INTEGER NOT NULL DEFAULT 1,
          last_price_sync_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
        CREATE INDEX IF NOT EXISTS idx_products_status ON products(status, is_available);

        CREATE TABLE IF NOT EXISTS margin_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope_type TEXT NOT NULL CHECK(scope_type IN ('GLOBAL', 'CATEGORY', 'PRODUCT')),
          scope_id TEXT,
          old_margin_type TEXT,
          old_margin_value REAL,
          new_margin_type TEXT NOT NULL,
          new_margin_value REAL NOT NULL,
          actor_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS coupons (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          description TEXT,
          discount_type TEXT NOT NULL CHECK(discount_type IN ('FIXED', 'PERCENT')),
          discount_value REAL NOT NULL CHECK(discount_value >= 0),
          min_purchase INTEGER NOT NULL DEFAULT 0 CHECK(min_purchase >= 0),
          max_discount INTEGER,
          claim_limit INTEGER CHECK(claim_limit IS NULL OR claim_limit > 0),
          claimed_count INTEGER NOT NULL DEFAULT 0 CHECK(claimed_count >= 0),
          per_customer_limit INTEGER NOT NULL DEFAULT 1 CHECK(per_customer_limit > 0),
          scope_type TEXT NOT NULL DEFAULT 'ALL' CHECK(scope_type IN ('ALL', 'CATEGORY', 'PRODUCT')),
          scope_id INTEGER,
          starts_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'INACTIVE')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS coupon_usages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE RESTRICT,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          transaction_id TEXT NOT NULL,
          discount_amount INTEGER NOT NULL CHECK(discount_amount >= 0),
          created_at TEXT NOT NULL,
          UNIQUE(coupon_id, transaction_id)
        );
        CREATE INDEX IF NOT EXISTS idx_coupon_usages_customer ON coupon_usages(coupon_id, customer_id);

        CREATE TABLE IF NOT EXISTS transactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          transaction_id TEXT NOT NULL UNIQUE,
          idempotency_key TEXT UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          platform TEXT NOT NULL CHECK(platform IN ('WHATSAPP', 'TELEGRAM', 'DASHBOARD')),
          product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
          product_sku_snapshot TEXT NOT NULL,
          product_name_snapshot TEXT NOT NULL,
          supplier_price_snapshot INTEGER NOT NULL,
          margin_snapshot INTEGER NOT NULL,
          coupon_code_snapshot TEXT,
          discount_snapshot INTEGER NOT NULL DEFAULT 0,
          unique_code INTEGER NOT NULL CHECK(unique_code BETWEEN 1 AND 99),
          payment_amount INTEGER NOT NULL CHECK(payment_amount > 0),
          payment_method TEXT NOT NULL DEFAULT 'QRIS',
          payment_status TEXT NOT NULL DEFAULT 'CREATED',
          supplier_status TEXT NOT NULL DEFAULT 'NONE',
          transaction_status TEXT NOT NULL DEFAULT 'CREATED',
          gateway_reference TEXT UNIQUE,
          qris_payload_json TEXT,
          qr_message_ref_json TEXT,
          supplier_reference TEXT UNIQUE,
          supplier_sn TEXT,
          supplier_message TEXT,
          destination TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expired_at TEXT,
          paid_at TEXT,
          completed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_transactions_customer ON transactions(customer_id);
        CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(transaction_status);
        CREATE INDEX IF NOT EXISTS idx_transactions_created ON transactions(created_at);

        -- Enforce Anti-Double-Order at the database level: max 1 active transaction per customer
        CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_tx_per_customer
          ON transactions(customer_id)
          WHERE transaction_status IN (
            'CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING',
            'PAID', 'PAID_PROCESSING', 'SUPPLIER_PENDING', 'SUPPLIER_PROCESSING'
          );

        -- Enforce unique payment_amount among active pending QRIS invoices to avoid collision
        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_payment_amount
          ON transactions(payment_amount)
          WHERE transaction_status IN ('CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING');

        CREATE TABLE IF NOT EXISTS transaction_status_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          transaction_id TEXT NOT NULL REFERENCES transactions(transaction_id) ON DELETE CASCADE,
          old_status TEXT,
          new_status TEXT NOT NULL,
          source TEXT NOT NULL,
          description TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tx_history_txid ON transaction_status_history(transaction_id);

        CREATE TABLE IF NOT EXISTS payment_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          gateway_event_id TEXT NOT NULL UNIQUE,
          gateway_reference TEXT,
          transaction_id TEXT,
          payload_safe TEXT NOT NULL,
          verification_status TEXT NOT NULL CHECK(verification_status IN ('VERIFIED', 'REJECTED', 'DUPLICATE')),
          processed_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_payment_events_ref ON payment_events(gateway_reference);

        CREATE TABLE IF NOT EXISTS supplier_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(transaction_id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED_DEFINITIVE', 'UNKNOWN')),
          attempts INTEGER NOT NULL DEFAULT 0,
          locked_by TEXT,
          locked_at TEXT,
          next_attempt_at TEXT NOT NULL,
          last_attempt_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_supplier_jobs_poll ON supplier_jobs(status, next_attempt_at);

        CREATE TABLE IF NOT EXISTS refunds (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(transaction_id) ON DELETE RESTRICT,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          amount INTEGER NOT NULL CHECK(amount > 0),
          reason TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PROCESSED' CHECK(status IN ('PENDING', 'PROCESSED')),
          approved_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          processed_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS refund_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ledger_id TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          transaction_id TEXT REFERENCES transactions(transaction_id) ON DELETE RESTRICT,
          entry_type TEXT NOT NULL CHECK(entry_type IN ('REFUND_CREDIT', 'MANUAL_ADJUSTMENT_CREDIT', 'MANUAL_ADJUSTMENT_DEBIT')),
          amount INTEGER NOT NULL,
          description TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_source TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_refund_ledger_customer ON refund_ledger(customer_id);

        -- Enforce append-only immutability on refund_ledger
        CREATE TRIGGER IF NOT EXISTS prevent_refund_ledger_update
        BEFORE UPDATE ON refund_ledger
        BEGIN
          SELECT RAISE(ABORT, 'refund_ledger is immutable and cannot be updated');
        END;

        CREATE TRIGGER IF NOT EXISTS prevent_refund_ledger_delete
        BEFORE DELETE ON refund_ledger
        BEGIN
          SELECT RAISE(ABORT, 'refund_ledger is immutable and cannot be deleted');
        END;

        CREATE TABLE IF NOT EXISTS settings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          setting_key TEXT NOT NULL UNIQUE,
          setting_value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          actor_id TEXT NOT NULL,
          actor_role TEXT NOT NULL,
          action TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_id TEXT,
          details_safe TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);

        -- Enforce append-only immutability on audit_logs
        CREATE TRIGGER IF NOT EXISTS prevent_audit_logs_update
        BEFORE UPDATE ON audit_logs
        BEGIN
          SELECT RAISE(ABORT, 'audit_logs is immutable and cannot be updated');
        END;

        CREATE TRIGGER IF NOT EXISTS prevent_audit_logs_delete
        BEFORE DELETE ON audit_logs
        BEGIN
          SELECT RAISE(ABORT, 'audit_logs is immutable and cannot be deleted');
        END;

        CREATE TABLE IF NOT EXISTS notification_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          dedupe_key TEXT NOT NULL UNIQUE,
          transaction_id TEXT,
          platform TEXT NOT NULL CHECK(platform IN ('WHATSAPP', 'TELEGRAM')),
          recipient_id TEXT NOT NULL,
          message_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'SENT', 'FAILED')),
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT NOT NULL,
          last_error TEXT,
          created_at TEXT NOT NULL,
          sent_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_notification_jobs_poll ON notification_jobs(status, next_attempt_at);

        CREATE TABLE IF NOT EXISTS price_sync_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          status TEXT NOT NULL CHECK(status IN ('RUNNING', 'SUCCESS', 'FAILED')),
          success_count INTEGER NOT NULL DEFAULT 0,
          failure_count INTEGER NOT NULL DEFAULT 0,
          details_safe TEXT
        );

        CREATE TABLE IF NOT EXISTS backup_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_name TEXT NOT NULL,
          file_size_bytes INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL CHECK(status IN ('SUCCESS', 'FAILED')),
          created_at TEXT NOT NULL,
          completed_at TEXT,
          details_safe TEXT
        );

        CREATE TABLE IF NOT EXISTS service_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          level TEXT NOT NULL,
          service TEXT NOT NULL,
          transaction_id TEXT,
          message TEXT NOT NULL,
          details_safe TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_service_logs_created ON service_logs(created_at);
      `);
    },
  },
  {
    id: '002',
    name: 'seed_default_settings_and_owner',
    up: (db) => {
      const now = new Date().toISOString();

      const insertSetting = db.prepare(`
        INSERT OR IGNORE INTO settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, ?)
      `);

      insertSetting.run('maintenance_mode', String(config.maintenanceModeDefault), now);
      insertSetting.run('global_margin_type', 'FIXED', now);
      insertSetting.run('global_margin_value', '1000', now);

      const adminCount = (db.prepare('SELECT COUNT(*) as cnt FROM admins').get() as { cnt: number }).cnt;
      if (adminCount === 0) {
        const res = db
          .prepare(
            `INSERT INTO admins (name, role, permissions_json, status, created_at, updated_at)
             VALUES (?, 'OWNER', '["*"]', 'ACTIVE', ?, ?)`
          )
          .run('Primary Owner', now, now);

        const adminId = Number(res.lastInsertRowid);
        if (config.auth.dashboardUser) {
          db.prepare(
            `INSERT OR IGNORE INTO admin_identities (admin_id, platform, platform_user_id, created_at)
             VALUES (?, 'DASHBOARD', ?, ?)`
          ).run(adminId, config.auth.dashboardUser, now);
        }
        if (config.auth.ownerWhatsappJid) {
          db.prepare(
            `INSERT OR IGNORE INTO admin_identities (admin_id, platform, platform_user_id, created_at)
             VALUES (?, 'WHATSAPP', ?, ?)`
          ).run(adminId, config.auth.ownerWhatsappJid, now);
        }
        if (config.auth.ownerTelegramId) {
          db.prepare(
            `INSERT OR IGNORE INTO admin_identities (admin_id, platform, platform_user_id, created_at)
             VALUES (?, 'TELEGRAM', ?, ?)`
          ).run(adminId, config.auth.ownerTelegramId, now);
        }
      }

      // Seed baseline PPOB categories (no fake products or fake transactions)
      const defaultCategories = [
        { name: 'Pulsa', slug: 'pulsa' },
        { name: 'Paket Data', slug: 'paket-data' },
        { name: 'Token PLN', slug: 'token-pln' },
        { name: 'E-Wallet', slug: 'e-wallet' },
      ];
      const insertCat = db.prepare(`
        INSERT OR IGNORE INTO categories (name, slug, margin_type, margin_value, status, created_at, updated_at)
        VALUES (?, ?, NULL, NULL, 'ACTIVE', ?, ?)
      `);
      for (const cat of defaultCategories) {
        insertCat.run(cat.name, cat.slug, now, now);
      }
    },
  },
  {
    id: '003',
    name: 'add_max_margin_cap',
    up: (db) => {
      const now = new Date().toISOString();
      const catCols = (db.prepare('PRAGMA table_info(categories)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!catCols.includes('max_margin')) {
        db.exec('ALTER TABLE categories ADD COLUMN max_margin INTEGER');
      }

      const prodCols = (db.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!prodCols.includes('max_margin')) {
        db.exec('ALTER TABLE products ADD COLUMN max_margin INTEGER');
      }

      const histCols = (db.prepare('PRAGMA table_info(margin_history)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!histCols.includes('old_max_margin')) {
        db.exec('ALTER TABLE margin_history ADD COLUMN old_max_margin INTEGER');
      }
      if (!histCols.includes('new_max_margin')) {
        db.exec('ALTER TABLE margin_history ADD COLUMN new_max_margin INTEGER');
      }

      db.prepare(
        `INSERT OR IGNORE INTO settings (setting_key, setting_value, updated_at)
         VALUES ('global_margin_max', '', ?)`
      ).run(now);
    },
  },
  {
    id: '004',
    name: 'add_confirmation_descriptions',
    up: (db) => {
      const now = new Date().toISOString();
      const prodCols = (db.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!prodCols.includes('description')) {
        db.exec('ALTER TABLE products ADD COLUMN description TEXT');
      }
      db.prepare(
        `INSERT OR IGNORE INTO settings (setting_key, setting_value, updated_at)
         VALUES ('confirmation_description', '', ?)`
      ).run(now);
    },
  },
  {
    id: '005',
    name: 'add_supplier_description',
    up: (db) => {
      const prodCols = (db.prepare('PRAGMA table_info(products)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!prodCols.includes('supplier_description')) {
        db.exec('ALTER TABLE products ADD COLUMN supplier_description TEXT');
      }
    },
  },
  {
    id: '006',
    name: 'allow_balance_payment_constraints',
    requiresForeignKeysOff: true,
    up: (db) => {
      db.exec(`
        CREATE TABLE transactions_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          transaction_id TEXT NOT NULL UNIQUE,
          idempotency_key TEXT UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          platform TEXT NOT NULL CHECK(platform IN ('WHATSAPP', 'TELEGRAM', 'DASHBOARD')),
          product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
          product_sku_snapshot TEXT NOT NULL,
          product_name_snapshot TEXT NOT NULL,
          supplier_price_snapshot INTEGER NOT NULL,
          margin_snapshot INTEGER NOT NULL,
          coupon_code_snapshot TEXT,
          discount_snapshot INTEGER NOT NULL DEFAULT 0,
          unique_code INTEGER NOT NULL CHECK(unique_code BETWEEN 0 AND 99),
          payment_amount INTEGER NOT NULL CHECK(payment_amount >= 0),
          payment_method TEXT NOT NULL DEFAULT 'QRIS',
          payment_status TEXT NOT NULL DEFAULT 'CREATED',
          supplier_status TEXT NOT NULL DEFAULT 'NONE',
          transaction_status TEXT NOT NULL DEFAULT 'CREATED',
          gateway_reference TEXT UNIQUE,
          qris_payload_json TEXT,
          qr_message_ref_json TEXT,
          supplier_reference TEXT UNIQUE,
          supplier_sn TEXT,
          supplier_message TEXT,
          destination TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expired_at TEXT,
          paid_at TEXT,
          completed_at TEXT
        );

        INSERT INTO transactions_new (
          id, transaction_id, idempotency_key, customer_id, platform, product_id,
          product_sku_snapshot, product_name_snapshot, supplier_price_snapshot, margin_snapshot,
          coupon_code_snapshot, discount_snapshot, unique_code, payment_amount,
          payment_method, payment_status, supplier_status, transaction_status,
          gateway_reference, qris_payload_json, qr_message_ref_json,
          supplier_reference, supplier_sn, supplier_message, destination,
          created_at, updated_at, expired_at, paid_at, completed_at
        )
        SELECT
          id, transaction_id, idempotency_key, customer_id, platform, product_id,
          product_sku_snapshot, product_name_snapshot, supplier_price_snapshot, margin_snapshot,
          coupon_code_snapshot, discount_snapshot, unique_code, payment_amount,
          payment_method, payment_status, supplier_status, transaction_status,
          gateway_reference, qris_payload_json, qr_message_ref_json,
          supplier_reference, supplier_sn, supplier_message, destination,
          created_at, updated_at, expired_at, paid_at, completed_at
        FROM transactions;

        DROP TABLE transactions;
        ALTER TABLE transactions_new RENAME TO transactions;

        CREATE INDEX IF NOT EXISTS idx_transactions_customer ON transactions(customer_id);
        CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(transaction_status);
        CREATE INDEX IF NOT EXISTS idx_transactions_created ON transactions(created_at);

        CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_tx_per_customer
          ON transactions(customer_id)
          WHERE transaction_status IN (
            'CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING',
            'PAID', 'PAID_PROCESSING', 'SUPPLIER_PENDING', 'SUPPLIER_PROCESSING'
          );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_payment_amount
          ON transactions(payment_amount)
          WHERE transaction_status IN ('CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING');

        DROP TRIGGER IF EXISTS prevent_refund_ledger_update;
        DROP TRIGGER IF EXISTS prevent_refund_ledger_delete;

        CREATE TABLE refund_ledger_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ledger_id TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          transaction_id TEXT REFERENCES transactions(transaction_id) ON DELETE RESTRICT,
          entry_type TEXT NOT NULL CHECK(entry_type IN ('REFUND_CREDIT', 'MANUAL_ADJUSTMENT_CREDIT', 'MANUAL_ADJUSTMENT_DEBIT', 'ORDER_PAYMENT_DEBIT')),
          amount INTEGER NOT NULL,
          description TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_source TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        INSERT INTO refund_ledger_new (
          id, ledger_id, customer_id, transaction_id, entry_type,
          amount, description, actor_id, actor_source, created_at
        )
        SELECT
          id, ledger_id, customer_id, transaction_id, entry_type,
          amount, description, actor_id, actor_source, created_at
        FROM refund_ledger;

        DROP TABLE refund_ledger;
        ALTER TABLE refund_ledger_new RENAME TO refund_ledger;

        CREATE INDEX IF NOT EXISTS idx_refund_ledger_customer ON refund_ledger(customer_id);

        CREATE TRIGGER IF NOT EXISTS prevent_refund_ledger_update
        BEFORE UPDATE ON refund_ledger
        BEGIN
          SELECT RAISE(ABORT, 'refund_ledger is immutable and cannot be updated');
        END;

        CREATE TRIGGER IF NOT EXISTS prevent_refund_ledger_delete
        BEFORE DELETE ON refund_ledger
        BEGIN
          SELECT RAISE(ABORT, 'refund_ledger is immutable and cannot be deleted');
        END;
      `);

      const fkViolations = db.pragma('foreign_key_check') as unknown[];
      if (fkViolations.length > 0) {
        throw new Error(`Migration 006 foreign_key_check failed: ${JSON.stringify(fkViolations)}`);
      }
    },
  },
  {
    id: '007',
    name: 'add_balance_adjustment_requests',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS balance_adjustment_requests (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          transaction_id TEXT REFERENCES transactions(transaction_id) ON DELETE SET NULL,
          entry_type TEXT NOT NULL CHECK(entry_type IN ('MANUAL_ADJUSTMENT_CREDIT', 'MANUAL_ADJUSTMENT_DEBIT')),
          amount INTEGER NOT NULL CHECK(amount > 0),
          reason TEXT NOT NULL,
          requested_by_actor TEXT NOT NULL,
          requested_by_role TEXT NOT NULL,
          requested_platform TEXT NOT NULL CHECK(requested_platform IN ('DASHBOARD', 'TELEGRAM', 'WHATSAPP', 'SYSTEM')),
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'APPROVED', 'REJECTED')),
          approved_by TEXT,
          decision_note TEXT,
          ledger_id TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_bal_adj_req_status ON balance_adjustment_requests(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_bal_adj_req_cus ON balance_adjustment_requests(customer_id);
      `);
    },
  },
  {
    id: '008',
    name: 'add_digiflazz_deposits',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS digiflazz_deposits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ticket_id TEXT NOT NULL UNIQUE,
          requested_amount INTEGER NOT NULL CHECK(requested_amount > 0),
          transfer_amount INTEGER NOT NULL CHECK(transfer_amount > 0),
          bank TEXT NOT NULL,
          payment_method TEXT,
          account_no TEXT,
          notes TEXT,
          owner_name TEXT NOT NULL,
          rc TEXT,
          actor_id TEXT NOT NULL,
          actor_role TEXT NOT NULL,
          source_platform TEXT NOT NULL CHECK(source_platform IN ('DASHBOARD', 'TELEGRAM')),
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_digiflazz_deposits_created ON digiflazz_deposits(created_at DESC);
      `);
    },
  },
  {
    id: '009',
    name: 'drop_unique_active_payment_amount',
    up: (db) => {
      db.exec(`
        DROP INDEX IF EXISTS idx_unique_active_payment_amount;
      `);
    },
  },
  {
    id: '010',
    name: 'add_coupon_requests',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS coupon_requests (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id TEXT NOT NULL UNIQUE,
          coupon_code TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          requested_by_actor TEXT NOT NULL,
          requested_by_role TEXT NOT NULL,
          requested_platform TEXT NOT NULL CHECK(requested_platform IN ('DASHBOARD', 'TELEGRAM', 'WHATSAPP', 'SYSTEM')),
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'APPROVED', 'REJECTED')),
          approved_by TEXT,
          decision_note TEXT,
          created_coupon_id INTEGER REFERENCES coupons(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          decided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_coupon_req_status ON coupon_requests(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_coupon_req_code ON coupon_requests(coupon_code);
      `);
    },
  },
  {
    id: '011',
    name: 'add_bot_receipt_usage_events',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_receipt_usage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL CHECK(event_type IN ('RECEIPT_LOOKUP', 'HISTORY_VIEW', 'RECEIPT_IMAGE_RENDER', 'ADMIN_LOOKUP', 'ADMIN_STATS_VIEW')),
          telegram_user_id TEXT NOT NULL,
          is_admin INTEGER NOT NULL DEFAULT 0 CHECK(is_admin IN (0, 1)),
          transaction_id TEXT,
          metadata_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_receipt_usage_created ON bot_receipt_usage_events(created_at);
        CREATE INDEX IF NOT EXISTS idx_bot_receipt_usage_type_created ON bot_receipt_usage_events(event_type, created_at);
        CREATE INDEX IF NOT EXISTS idx_bot_receipt_usage_user ON bot_receipt_usage_events(telegram_user_id);
      `);
    },
  },
  {
    id: '012',
    name: 'add_support_tickets',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS support_tickets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ticket_id TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          telegram_user_id TEXT NOT NULL,
          customer_display_name TEXT,
          category TEXT NOT NULL,
          subject TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN', 'CLOSED')),
          forum_chat_id TEXT,
          forum_thread_id INTEGER,
          closed_by TEXT,
          closed_at TEXT,
          last_message_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_support_tickets_customer ON support_tickets(customer_id, status, id DESC);
        CREATE INDEX IF NOT EXISTS idx_support_tickets_tg_user ON support_tickets(telegram_user_id, status, id DESC);
        CREATE INDEX IF NOT EXISTS idx_support_tickets_forum_thread ON support_tickets(forum_chat_id, forum_thread_id);

        CREATE TABLE IF NOT EXISTS support_ticket_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ticket_id TEXT NOT NULL REFERENCES support_tickets(ticket_id) ON DELETE CASCADE,
          sender_role TEXT NOT NULL CHECK(sender_role IN ('CUSTOMER', 'ADMIN', 'SYSTEM')),
          sender_id TEXT NOT NULL,
          sender_name TEXT,
          message_type TEXT NOT NULL DEFAULT 'TEXT' CHECK(message_type IN ('TEXT', 'PHOTO')),
          message_text TEXT,
          media_file_id TEXT,
          telegram_message_id INTEGER,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_support_ticket_msgs_ticket ON support_ticket_messages(ticket_id, id ASC);
      `);
    },
  },
  {
    id: '013',
    name: 'add_guides_and_ticket_dm_refs',
    up: (db) => {
      const now = new Date().toISOString();
      db.exec(`
        CREATE TABLE IF NOT EXISTS guides (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          slug TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          content TEXT NOT NULL,
          icon TEXT NOT NULL DEFAULT '📘',
          sort_order INTEGER NOT NULL DEFAULT 100,
          is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_guides_active_order ON guides(is_active, sort_order ASC, id ASC);
      `);

      const ticketCols = (
        db.prepare('PRAGMA table_info(support_tickets)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      if (!ticketCols.includes('dm_message_ids_json')) {
        db.exec(`ALTER TABLE support_tickets ADD COLUMN dm_message_ids_json TEXT NOT NULL DEFAULT '[]'`);
      }

      const defaultGuides = [
        {
          slug: 'cara-pembelian',
          title: 'Cara Pembelian Layanan',
          summary: 'Alur memilih kategori, operator/brand, seri paket, durasi, hingga checkout.',
          icon: '📘',
          sortOrder: 10,
          content:
            `*1. Pilih Layanan*\n` +
            `Buka menu *Beli Layanan* lalu pilih kategori produk (misal Pulsa, Paket Data, Token PLN, atau E-Wallet).\n\n` +
            `*2. Deteksi Otomatis & Filter Paket*\n` +
            `Untuk kategori Pulsa/Data, kirim langsung nomor HP tujuan agar operator terdeteksi otomatis, atau pilih operator, seri paket, dan masa aktif secara bertahap.\n\n` +
            `*3. Konfirmasi & Pembayaran*\n` +
            `Periksa rincian produk, nomor tujuan, serta total bayar lalu selesaikan pembayaran via *QRIS* atau *Saldo Akun*.`,
        },
        {
          slug: 'pembayaran-saldo',
          title: 'Pembayaran QRIS & Saldo',
          summary: 'Informasi invoice QRIS, batas waktu, pembayaran saldo, dan refund otomatis.',
          icon: '🏦',
          sortOrder: 20,
          content:
            `*Pembayaran QRIS*\n` +
            `Setiap invoice QRIS menampilkan nominal tepat beserta batas waktu kedaluwarsa. Pesanan diproses otomatis sesaat setelah pembayaran terverifikasi.\n\n` +
            `*Pembayaran Saldo*\n` +
            `Jika saldo akun mencukupi, opsi *Bayar Saldo* muncul pada layar konfirmasi tanpa perlu scan QRIS.\n\n` +
            `*Pengembalian Dana (Refund)*\n` +
            `Apabila transaksi gagal setelah pembayaran berhasil, dana otomatis dikembalikan ke saldo akun dan tercatat di *Riwayat Saldo*.`,
        },
        {
          slug: 'poin-loyalitas',
          title: 'Poin Loyalitas & Tier',
          summary: 'Cara pengumpulan poin loyalitas dan tingkatan tier pelanggan.',
          icon: '💠',
          sortOrder: 30,
          content:
            `*Perolehan Poin*\n` +
            `Setiap Rp1.000 dari transaksi berstatus *Berhasil* menghasilkan *1 poin loyalitas*.\n\n` +
            `*Tingkatan Tier Pelanggan*\n` +
            `• *Bronze*: Rp0 – Rp249.999\n` +
            `• *Silver*: Total belanja mulai Rp250.000\n` +
            `• *Gold*: Total belanja mulai Rp1.000.000\n` +
            `• *Platinum*: Total belanja mulai Rp5.000.000\n\n` +
            `Progres poin dan tier aktual dapat dipantau kapan saja melalui menu *Profil Saya → Poin & Loyalitas*.`,
        },
        {
          slug: 'voucher-promo',
          title: 'Penggunaan Voucher',
          summary: 'Cara memasang kode kupon diskon sebelum melakukan pemesanan.',
          icon: '🗒️',
          sortOrder: 40,
          content:
            `*Cara Redeem Voucher*\n` +
            `1. Buka *Profil Saya → Pengaturan Akun → Redeem Voucher*, atau ketik perintah \`/voucher KODE\`.\n` +
            `2. Setelah valid, voucher otomatis tersimpan dan langsung memotong nominal pesanan berikutnya yang memenuhi syarat.\n\n` +
            `*Alternatif Order Cepat*\n` +
            `Gunakan format \`/order <SKU> <TUJUAN> <KUPON>\` untuk langsung memasang kode promo pada pesanan.`,
        },
        {
          slug: 'tiket-bantuan',
          title: 'Ketentuan Tiket Bantuan',
          summary: 'Cara mengajukan tiket keluhan teks/foto serta masa retensi 7 hari.',
          icon: '💬',
          sortOrder: 50,
          content:
            `*Membuat & Membalas Tiket*\n` +
            `1. Pilih menu *Tiket Bantuan → Buat Tiket Baru*, tentukan kategori kendala, lalu kirim pesan teks atau lampiran foto.\n` +
            `2. Balasan tim admin akan langsung masuk ke chat pribadi Anda dan tercatat di menu *Tiket Saya*.\n\n` +
            `*Masa Retensi Otomatis*\n` +
            `Demi menjaga privasi dan kerapian data, tiket bantuan akan terhapus permanen secara otomatis setelah *7 hari* tanpa aktivitas atau *7 hari* setelah tiket ditutup.`,
        },
      ];

      const insertGuide = db.prepare(`
        INSERT OR IGNORE INTO guides (slug, title, summary, content, icon, sort_order, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      `);
      for (const g of defaultGuides) {
        insertGuide.run(g.slug, g.title, g.summary, g.content, g.icon, g.sortOrder, now, now);
      }
    },
  },
  {
    id: '014',
    name: 'add_referral_program',
    requiresForeignKeysOff: true,
    up: (db) => {
      const now = new Date().toISOString();

      db.exec(`
        ALTER TABLE customers ADD COLUMN referral_code TEXT;
        ALTER TABLE customers ADD COLUMN referred_by_customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL;
        ALTER TABLE customers ADD COLUMN referred_at TEXT;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_referral_code
          ON customers(referral_code)
          WHERE referral_code IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_customers_referred_by
          ON customers(referred_by_customer_id);

        DROP TRIGGER IF EXISTS prevent_refund_ledger_update;
        DROP TRIGGER IF EXISTS prevent_refund_ledger_delete;

        CREATE TABLE refund_ledger_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ledger_id TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          transaction_id TEXT REFERENCES transactions(transaction_id) ON DELETE RESTRICT,
          entry_type TEXT NOT NULL CHECK(entry_type IN (
            'REFUND_CREDIT',
            'MANUAL_ADJUSTMENT_CREDIT',
            'MANUAL_ADJUSTMENT_DEBIT',
            'ORDER_PAYMENT_DEBIT',
            'REFERRAL_COMMISSION_CREDIT'
          )),
          amount INTEGER NOT NULL,
          description TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_source TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        INSERT INTO refund_ledger_new (
          id, ledger_id, customer_id, transaction_id, entry_type,
          amount, description, actor_id, actor_source, created_at
        )
        SELECT
          id, ledger_id, customer_id, transaction_id, entry_type,
          amount, description, actor_id, actor_source, created_at
        FROM refund_ledger;

        DROP TABLE refund_ledger;
        ALTER TABLE refund_ledger_new RENAME TO refund_ledger;

        CREATE INDEX IF NOT EXISTS idx_refund_ledger_customer ON refund_ledger(customer_id);

        CREATE TRIGGER IF NOT EXISTS prevent_refund_ledger_update
        BEFORE UPDATE ON refund_ledger
        BEGIN
          SELECT RAISE(ABORT, 'refund_ledger is immutable and cannot be updated');
        END;

        CREATE TRIGGER IF NOT EXISTS prevent_refund_ledger_delete
        BEFORE DELETE ON refund_ledger
        BEGIN
          SELECT RAISE(ABORT, 'refund_ledger is immutable and cannot be deleted');
        END;

        CREATE TABLE IF NOT EXISTS referral_commissions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          commission_id TEXT NOT NULL UNIQUE,
          referrer_customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          referred_customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(transaction_id) ON DELETE RESTRICT,
          transaction_amount INTEGER NOT NULL,
          margin_snapshot INTEGER NOT NULL,
          commission_amount INTEGER NOT NULL,
          ledger_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_referral_commissions_referrer
          ON referral_commissions(referrer_customer_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_referral_commissions_referred
          ON referral_commissions(referred_customer_id);
      `);

      const existingCustomers = db
        .prepare('SELECT id, referral_code FROM customers ORDER BY id ASC')
        .all() as Array<{ id: number; referral_code: string | null }>;
      const usedCodes = new Set<string>();
      for (const c of existingCustomers) {
        if (c.referral_code) usedCodes.add(c.referral_code.toUpperCase());
      }
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const updateCodeStmt = db.prepare('UPDATE customers SET referral_code = ? WHERE id = ?');
      for (const c of existingCustomers) {
        if (c.referral_code) continue;
        let code = '';
        do {
          const bytes = crypto.randomBytes(6);
          let suffix = '';
          for (let i = 0; i < 6; i++) {
            suffix += alphabet[bytes[i] % alphabet.length];
          }
          code = `REF${suffix}`;
        } while (usedCodes.has(code));
        usedCodes.add(code);
        updateCodeStmt.run(code, c.id);
      }

      const defaultReferralConfig = JSON.stringify({
        enabled: true,
        commissionMode: 'PERCENT_MARGIN',
        commissionPercent: 20,
        commissionFixed: 300,
        minMargin: 500,
        maxCommissionPerTx: 2500,
        maxRewardedTxPerInvitee: 0,
        claimWindowHours: 24,
        updatedAt: now,
      });

      db.prepare(
        `INSERT OR IGNORE INTO settings (setting_key, setting_value, updated_at)
         VALUES ('referral_config', ?, ?)`
      ).run(defaultReferralConfig, now);

      db.prepare(
        `INSERT OR IGNORE INTO guides (slug, title, summary, content, icon, sort_order, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(
        'program-referral',
        'Program Referral & Komisi',
        'Cara mengajak teman, klaim kode pengundang, syarat komisi aman, dan pencairan ke saldo.',
        `*Cara Kerja Program Referral*\n` +
          `1. Buka menu *Profil Saya → Program Referral* untuk menyalin kode unik atau tautan undangan Telegram Anda.\n` +
          `2. Teman baru yang membuka tautan undangan atau memasukkan kode referral Anda sebelum transaksi pertama akan terhubung ke akun Anda.\n` +
          `3. Setiap kali teman menyelesaikan transaksi berstatus *Berhasil* yang memenuhi syarat margin minimum, Anda otomatis memperoleh komisi langsung ke *Saldo Akun*.\n\n` +
          `*Ketentuan & Keamanan*\n` +
          `• Klaim kode pengundang hanya berlaku untuk akun baru dalam batas waktu klaim dan sebelum transaksi pertama.\n` +
          `• Tidak diperbolehkan mengundang akun milik sendiri (termasuk akun WhatsApp dan Telegram yang terhubung).\n` +
          `• Komisi masuk ke saldo akun hanya setelah transaksi teman benar-benar *Berhasil* dan aman secara margin produk.`,
        '🤝',
        60,
        now,
        now
      );

      const fkViolations = db.pragma('foreign_key_check') as unknown[];
      if (fkViolations.length > 0) {
        throw new Error(`Migration 014 foreign_key_check failed: ${JSON.stringify(fkViolations)}`);
      }
    },
  },
  {
    id: '015',
    name: 'xl_loyalty_system_and_ledger',
    up(db) {
      const now = new Date().toISOString();

      const customerCols = db.pragma('table_info(customers)') as Array<{ name: string }>;
      const customerColNames = new Set(customerCols.map((c) => c.name));
      if (!customerColNames.has('loyalty_tier')) {
        db.exec(`ALTER TABLE customers ADD COLUMN loyalty_tier TEXT NOT NULL DEFAULT 'Member';`);
      }
      if (!customerColNames.has('loyalty_tier_updated_at')) {
        db.exec(`ALTER TABLE customers ADD COLUMN loyalty_tier_updated_at TEXT;`);
      }
      if (!customerColNames.has('loyalty_cycle_month')) {
        db.exec(`ALTER TABLE customers ADD COLUMN loyalty_cycle_month TEXT;`);
      }
      if (!customerColNames.has('loyalty_upgrade_window_start')) {
        db.exec(`ALTER TABLE customers ADD COLUMN loyalty_upgrade_window_start TEXT;`);
      }
      if (!customerColNames.has('loyalty_points_reset_year')) {
        db.exec(`ALTER TABLE customers ADD COLUMN loyalty_points_reset_year INTEGER;`);
      }

      const txCols = db.pragma('table_info(transactions)') as Array<{ name: string }>;
      const txColNames = new Set(txCols.map((c) => c.name));
      if (!txColNames.has('loyalty_points_used')) {
        db.exec(`ALTER TABLE transactions ADD COLUMN loyalty_points_used INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!txColNames.has('loyalty_discount_snapshot')) {
        db.exec(`ALTER TABLE transactions ADD COLUMN loyalty_discount_snapshot INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!txColNames.has('loyalty_points_earned')) {
        db.exec(`ALTER TABLE transactions ADD COLUMN loyalty_points_earned INTEGER NOT NULL DEFAULT 0;`);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS loyalty_point_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ledger_id TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          transaction_id TEXT REFERENCES transactions(transaction_id) ON DELETE SET NULL,
          entry_type TEXT NOT NULL CHECK(entry_type IN (
            'EARN_TX',
            'REDEEM_ORDER_DEBIT',
            'REDEEM_REFUND_CREDIT',
            'YEARLY_RESET_DEBIT',
            'ADMIN_ADJUSTMENT_CREDIT',
            'ADMIN_ADJUSTMENT_DEBIT'
          )),
          points_delta INTEGER NOT NULL,
          description TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_source TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_loyalty_point_ledger_customer
          ON loyalty_point_ledger(customer_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_loyalty_point_ledger_tx
          ON loyalty_point_ledger(transaction_id);

        CREATE TRIGGER IF NOT EXISTS prevent_loyalty_point_ledger_update
        BEFORE UPDATE ON loyalty_point_ledger
        BEGIN
          SELECT RAISE(ABORT, 'loyalty_point_ledger is immutable and cannot be updated');
        END;

        CREATE TRIGGER IF NOT EXISTS prevent_loyalty_point_ledger_delete
        BEFORE DELETE ON loyalty_point_ledger
        BEGIN
          SELECT RAISE(ABORT, 'loyalty_point_ledger is immutable and cannot be deleted');
        END;
      `);

      const defaultLoyaltyConfig = JSON.stringify({
        enabled: true,
        pointValueRupiah: 1,
        minRedeemPoints: 0,
        maxRedeemMarginPercent: 50,
        resetMonth: 1,
        resetDay: 1,
        tiers: {
          Member: { maintainAmount: 0, upgradeAmount: 0, earnPer1000: 1 },
          Silver: { maintainAmount: 75000, upgradeAmount: 300000, earnPer1000: 2 },
          Gold: { maintainAmount: 100000, upgradeAmount: 400000, earnPer1000: 3 },
          Platinum: { maintainAmount: 125000, upgradeAmount: 500000, earnPer1000: 5 },
        },
        updatedAt: now,
      });

      db.prepare(
        `INSERT OR IGNORE INTO settings (setting_key, setting_value, updated_at)
         VALUES ('loyalty_config', ?, ?)`
      ).run(defaultLoyaltyConfig, now);

      const newGuideContent =
        `*Tingkatan Tier & Target Belanja*\n` +
        `• *Member* (default): Tanpa syarat minimum • *1 poin* / Rp1.000\n` +
        `• *Silver*: Pertahankan *Rp75.000/bulan* • Naik dari Member *Rp300.000* (3 bulan) • *2 poin* / Rp1.000\n` +
        `• *Gold*: Pertahankan *Rp100.000/bulan* • Naik dari Silver *Rp400.000* (3 bulan) • *3 poin* / Rp1.000\n` +
        `• *Platinum*: Pertahankan *Rp125.000/bulan* • Naik dari Gold *Rp500.000* (3 bulan) • *5 poin* / Rp1.000\n\n` +
        `*Cara Naik & Pertahankan Tier*\n` +
        `• Perhitungan target pertahankan direset setiap *tanggal 1 awal bulan* (00:00 WIB) dan direset juga saat naik tier.\n` +
        `• Akumulasi naik tier dihitung dalam rentang *3 bulan kalender* dan direset ke 0 setiap berhasil naik tier.\n` +
        `• Jika baru naik tier di tengah bulan, tier baru langsung aman hingga bulan berikutnya sebelum evaluasi pertahankan dimulai.\n\n` +
        `*Nilai Tukar & Penggunaan Poin*\n` +
        `• *1 koin loyalitas = Rp1* dan dapat digunakan sebagai potongan harga langsung saat checkout (tombol pilihan *Pakai Poin* sebelum konfirmasi).\n` +
        `• Minimal penukaran bebas, dengan batas keamanan margin otomatis agar transaksi tetap aman.\n` +
        `• Apabila pesanan dibatalkan, kedaluwarsa, atau gagal diproses, poin yang terpakai otomatis dikembalikan.\n\n` +
        `*Masa Berlaku Poin*\n` +
        `• Seluruh sisa koin loyalitas akan direset setiap *1 Januari* (00:00 WIB).\n` +
        `• Status tier, saldo poin, dan progres aktual dapat dipantau di menu *Profil Saya → Poin & Loyalitas*.`;

      const existingGuide = db
        .prepare(`SELECT id FROM guides WHERE slug = 'poin-loyalitas' LIMIT 1`)
        .get() as { id: number } | undefined;

      if (existingGuide) {
        db.prepare(
          `UPDATE guides
           SET title = ?, summary = ?, content = ?, updated_at = ?
           WHERE slug = 'poin-loyalitas'`
        ).run(
          'Poin Loyalitas & Tier',
          'Aturan tier Member–Platinum, target bulanan & 3 bulan, rasio poin, penukaran 1:1, dan reset tahunan.',
          newGuideContent,
          now
        );
      } else {
        db.prepare(
          `INSERT INTO guides (slug, title, summary, content, icon, sort_order, is_active, created_at, updated_at)
           VALUES ('poin-loyalitas', ?, ?, ?, '💠', 30, 1, ?, ?)`
        ).run(
          'Poin Loyalitas & Tier',
          'Aturan tier Member–Platinum, target bulanan & 3 bulan, rasio poin, penukaran 1:1, dan reset tahunan.',
          newGuideContent,
          now,
          now
        );
      }
    },
  },
  {
    id: '016',
    name: 'telegram_only_referral_and_clean_guides',
    up(db) {
      const now = new Date().toISOString();

      // Sync existing Telegram customers to static numeric Telegram ID referral codes
      const tgIdentities = db
        .prepare(
          `SELECT customer_id, platform_user_id
           FROM customer_identities
           WHERE platform = 'TELEGRAM'
           ORDER BY id ASC`
        )
        .all() as Array<{ customer_id: number; platform_user_id: string }>;

      const tgByCustomer = new Map<number, string>();
      for (const row of tgIdentities) {
        if (!tgByCustomer.has(row.customer_id)) {
          const clean = String(row.platform_user_id || '').trim();
          if (/^\d{4,24}$/.test(clean)) {
            tgByCustomer.set(row.customer_id, clean);
          }
        }
      }

      // First clear non-Telegram customers' referral codes so WA-only accounts cannot be claimed
      const allCustomers = db
        .prepare('SELECT id FROM customers')
        .all() as Array<{ id: number }>;
      const clearCodeStmt = db.prepare('UPDATE customers SET referral_code = NULL, updated_at = ? WHERE id = ?');
      for (const c of allCustomers) {
        if (!tgByCustomer.has(c.id)) {
          clearCodeStmt.run(now, c.id);
        }
      }

      const usedCodes = new Set<string>();
      const setCodeStmt = db.prepare('UPDATE customers SET referral_code = ?, updated_at = ? WHERE id = ?');
      for (const [customerId, tgId] of tgByCustomer.entries()) {
        if (usedCodes.has(tgId)) continue;
        const clash = db
          .prepare('SELECT id FROM customers WHERE UPPER(referral_code) = ? AND id != ?')
          .get(tgId.toUpperCase(), customerId) as { id: number } | undefined;
        if (clash) {
          clearCodeStmt.run(now, clash.id);
        }
        setCodeStmt.run(tgId, now, customerId);
        usedCodes.add(tgId);
      }

      // Clean customer-facing guides so no margin/internal business rules are ever leaked
      const referralGuideContent =
        `*Cara Kerja Program Referral (Khusus Telegram)*\n` +
        `1. Program referral khusus tersedia melalui bot *Telegram*.\n` +
        `2. Buka menu *Profil Saya → Program Referral → Link Referral* untuk menyalin tautan undangan Telegram Anda (format \`ref_<ID_Telegram>\`).\n` +
        `3. Teman baru yang membuka tautan undangan atau memasukkan kode referral Anda sebelum transaksi pertama akan otomatis terhubung ke akun Anda.\n` +
        `4. Setiap kali teman menyelesaikan transaksi berstatus *Berhasil* yang memenuhi syarat, Anda otomatis memperoleh komisi langsung ke *Saldo Akun*.\n\n` +
        `*Ketentuan & Keamanan*\n` +
        `• Klaim kode pengundang hanya berlaku untuk pengguna Telegram baru dalam batas waktu klaim dan sebelum transaksi pertama.\n` +
        `• Tidak diperbolehkan mengundang akun milik sendiri.\n` +
        `• Komisi masuk ke saldo akun hanya setelah transaksi teman benar-benar *Berhasil*.`;

      db.prepare(
        `UPDATE guides
         SET title = ?, summary = ?, content = ?, updated_at = ?
         WHERE slug = 'program-referral'`
      ).run(
        'Program Referral & Komisi',
        'Khusus pengguna Telegram: cara mengajak teman, klaim kode pengundang, dan komisi otomatis ke saldo.',
        referralGuideContent,
        now
      );

      const loyaltyGuideContent =
        `*Tingkatan Tier & Target Belanja*\n` +
        `• *Member* (default): Tanpa syarat minimum • *1 poin* / Rp1.000\n` +
        `• *Silver*: Pertahankan *Rp75.000/bulan* • Naik dari Member *Rp300.000* (3 bulan) • *2 poin* / Rp1.000\n` +
        `• *Gold*: Pertahankan *Rp100.000/bulan* • Naik dari Silver *Rp400.000* (3 bulan) • *3 poin* / Rp1.000\n` +
        `• *Platinum*: Pertahankan *Rp125.000/bulan* • Naik dari Gold *Rp500.000* (3 bulan) • *5 poin* / Rp1.000\n\n` +
        `*Cara Naik & Pertahankan Tier*\n` +
        `• Perhitungan target pertahankan direset setiap *tanggal 1 awal bulan* (00:00 WIB) dan direset juga saat naik tier.\n` +
        `• Akumulasi naik tier dihitung dalam rentang *3 bulan kalender* dan direset ke 0 setiap berhasil naik tier.\n` +
        `• Jika baru naik tier di tengah bulan, tier baru langsung aman hingga bulan berikutnya sebelum evaluasi pertahankan dimulai.\n\n` +
        `*Nilai Tukar & Penggunaan Poin*\n` +
        `• *1 koin loyalitas = Rp1* dan dapat digunakan sebagai potongan harga langsung saat checkout (tombol pilihan *Pakai Poin* sebelum konfirmasi).\n` +
        `• Minimal penukaran bebas, dengan batas penggunaan per transaksi sesuai ketentuan yang berlaku.\n` +
        `• Apabila pesanan dibatalkan, kedaluwarsa, atau gagal diproses, poin yang terpakai otomatis dikembalikan.\n\n` +
        `*Masa Berlaku Poin*\n` +
        `• Seluruh sisa koin loyalitas akan direset setiap *1 Januari* (00:00 WIB).\n` +
        `• Status tier, saldo poin, dan progres aktual dapat dipantau di menu *Profil Saya → Poin & Loyalitas*.`;

      db.prepare(
        `UPDATE guides
         SET content = ?, updated_at = ?
         WHERE slug = 'poin-loyalitas'`
      ).run(loyaltyGuideContent, now);
    },
  },
  {
    id: '017',
    name: 'cleanup_empty_categories',
    up: (db) => {
      const productCount = (db.prepare('SELECT COUNT(*) as cnt FROM products').get() as { cnt: number }).cnt;
      if (productCount === 0) return;

      const now = new Date().toISOString();
      const categories = db.prepare('SELECT id, status FROM categories').all() as Array<{
        id: number;
        status: 'ACTIVE' | 'INACTIVE';
      }>;
      const countStmt = db.prepare(
        `SELECT
           COUNT(*) as totalCount,
           SUM(CASE WHEN status = 'ACTIVE' AND is_available = 1 THEN 1 ELSE 0 END) as activeCount
         FROM products
         WHERE category_id = ?`
      );
      const deleteStmt = db.prepare('DELETE FROM categories WHERE id = ?');
      const updateStatusStmt = db.prepare('UPDATE categories SET status = ?, updated_at = ? WHERE id = ?');

      for (const cat of categories) {
        const counts = countStmt.get(cat.id) as { totalCount: number; activeCount: number | null };
        const totalCount = counts.totalCount || 0;
        const activeCount = counts.activeCount || 0;
        if (totalCount === 0) {
          deleteStmt.run(cat.id);
        } else if (activeCount > 0 && cat.status !== 'ACTIVE') {
          updateStatusStmt.run('ACTIVE', now, cat.id);
        } else if (activeCount === 0 && cat.status !== 'INACTIVE') {
          updateStatusStmt.run('INACTIVE', now, cat.id);
        }
      }
    },
  },
  {
    id: '018',
    name: 'add_tiered_margin_support',
    up: (db) => {
      const catCols = (db.prepare('PRAGMA table_info(categories)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!catCols.includes('margin_tiers_json')) {
        db.exec('ALTER TABLE categories ADD COLUMN margin_tiers_json TEXT');
      }
    },
  },
];

export function runMigrations(customDb?: Database.Database): void {
  const db = customDb || getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db.prepare('SELECT id FROM schema_migrations').all() as { id: string }[];
  const appliedIds = new Set(appliedRows.map((r) => r.id));

  for (const migration of MIGRATIONS) {
    if (appliedIds.has(migration.id)) continue;

    if (migration.requiresForeignKeysOff) {
      db.pragma('foreign_keys = OFF');
    }
    try {
      withTransaction((txDb) => {
        migration.up(txDb);
        txDb
          .prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.id, migration.name, new Date().toISOString());
      }, db);
    } finally {
      if (migration.requiresForeignKeysOff) {
        db.pragma('foreign_keys = ON');
      }
    }

    logger.info(`Applied database migration ${migration.id}_${migration.name}`, {
      service: 'migration',
    });
  }
}

export function verifyDatabaseIntegrity(customDb?: Database.Database): boolean {
  const db = customDb || getDb();
  const requiredTables = [
    'customers',
    'customer_identities',
    'admins',
    'admin_identities',
    'transactions',
    'transaction_status_history',
    'payment_events',
    'supplier_jobs',
    'products',
    'categories',
    'coupons',
    'coupon_requests',
    'coupon_usages',
    'refund_ledger',
    'refunds',
    'balance_adjustment_requests',
    'settings',
    'audit_logs',
    'notification_jobs',
    'price_sync_logs',
    'backup_logs',
    'digiflazz_deposits',
    'bot_receipt_usage_events',
    'support_tickets',
    'support_ticket_messages',
    'guides',
    'referral_commissions',
    'loyalty_point_ledger',
  ];

  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all() as { name: string }[];
  const existing = new Set(rows.map((r) => r.name));

  for (const table of requiredTables) {
    if (!existing.has(table)) {
      throw new Error(`Database integrity check failed: missing table '${table}'`);
    }
  }
  return true;
}

export function generateLinkToken(): { rawCode: string; codeHash: string } {
  // 8-character uppercase alphanumeric code excluding ambiguous chars
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let rawCode = '';
  for (let i = 0; i < 8; i++) {
    rawCode += alphabet[bytes[i] % alphabet.length];
  }
  const codeHash = crypto.createHash('sha256').update(rawCode).digest('hex');
  return { rawCode, codeHash };
}
