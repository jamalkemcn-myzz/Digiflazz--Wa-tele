import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireReceiptApiAuth } from '../middleware/auth';
import {
  createReceiptServiceRateLimiter,
  createReceiptUserRateLimiter,
} from '../middleware/rate-limit';
import {
  getAdminBotStatistics,
  getAdminTransactionStatistics,
  listAdminReceiptHistory,
  listCustomerReceiptHistory,
  lookupAdminReceipts,
  lookupCustomerReceipt,
  ReceiptApiError,
  trackBotUsageEvent,
} from '../../services/receipt-api.service';
import { logger } from '../../logging/logger';

function ensurePlainObjectBody(req: Request, res: Response, next: NextFunction): void {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    res.status(400).json({
      ok: false,
      error: 'Body permintaan harus berupa objek JSON yang valid.',
    });
    return;
  }
  next();
}

export interface ReceiptRouterOptions {
  serviceMaxRequests?: number;
  userMaxRequests?: number;
}

export function createReceiptRouter(options?: ReceiptRouterOptions): Router {
  const router = Router();
  const serviceLimiter = createReceiptServiceRateLimiter(options?.serviceMaxRequests ?? 240);
  const userLimiter = createReceiptUserRateLimiter(options?.userMaxRequests ?? 60);

  router.use(serviceLimiter);
  router.use(requireReceiptApiAuth);
  router.use(ensurePlainObjectBody);
  router.use(userLimiter);

  router.post('/lookup', (req: Request, res: Response) => {
    const result = lookupCustomerReceipt({
      transactionId: req.body.transactionId,
      telegramUserId: req.body.telegramUserId,
    });
    res.status(200).json(result);
  });

  router.post('/history', (req: Request, res: Response) => {
    const result = listCustomerReceiptHistory({
      telegramUserId: req.body.telegramUserId,
      limit: req.body.limit,
      cursor: req.body.cursor,
    });
    res.status(200).json(result);
  });

  router.post('/admin/lookup', (req: Request, res: Response) => {
    const result = lookupAdminReceipts({
      adminTelegramId: req.body.adminTelegramId,
      transactionId: req.body.transactionId,
      userId: req.body.userId,
      telegramUserId: req.body.telegramUserId,
    });
    res.status(200).json(result);
  });

  router.post('/admin/history', (req: Request, res: Response) => {
    const result = listAdminReceiptHistory({
      adminTelegramId: req.body.adminTelegramId,
      limit: req.body.limit,
      cursor: req.body.cursor,
      status: req.body.status,
      dateFrom: req.body.dateFrom,
      dateTo: req.body.dateTo,
      query: req.body.query,
      userId: req.body.userId,
      telegramUserId: req.body.telegramUserId,
    });
    res.status(200).json(result);
  });

  router.post('/admin/statistics', (req: Request, res: Response) => {
    const result = getAdminTransactionStatistics({
      adminTelegramId: req.body.adminTelegramId,
      dateFrom: req.body.dateFrom,
      dateTo: req.body.dateTo,
    });
    res.status(200).json(result);
  });

  router.post('/bot-usage/track', (req: Request, res: Response) => {
    const result = trackBotUsageEvent({
      eventType: req.body.eventType,
      telegramUserId: req.body.telegramUserId,
      isAdmin: req.body.isAdmin,
      transactionId: req.body.transactionId,
      metadata: req.body.metadata,
    });
    res.status(200).json(result);
  });

  router.post('/admin/bot-statistics', (req: Request, res: Response) => {
    const result = getAdminBotStatistics({
      adminTelegramId: req.body.adminTelegramId,
      dateFrom: req.body.dateFrom,
      dateTo: req.body.dateTo,
    });
    res.status(200).json(result);
  });

  // Fallback for unmatched paths under /api/internal/receipt/*
  router.use((_req: Request, res: Response) => {
    res.status(404).json({
      ok: false,
      error: 'Endpoint internal receipt tidak ditemukan.',
    });
  });

  // Dedicated error handler ensuring exact JSON format & never leaking stack traces
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ReceiptApiError) {
      res.status(err.statusCode).json({
        ok: false,
        error: err.message,
      });
      return;
    }

    const message = err instanceof Error ? err.message : 'Unexpected receipt API error';
    logger.error('Internal Receipt API error', {
      service: 'receipt-api',
      details: { message },
    });
    res.status(500).json({
      ok: false,
      error: 'Terjadi kesalahan internal pada server.',
    });
  });

  return router;
}
