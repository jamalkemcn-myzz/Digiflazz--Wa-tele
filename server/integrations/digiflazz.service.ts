import { defaultDigiflazzClient, type DigiflazzDepositResult, type DigiflazzPort } from './digiflazz.client';
import { runDigiflazzPriceSync, isPriceSyncRunning } from './digiflazz.price-sync';
import { inquireSupplierTransaction } from './digiflazz.inquiry.service';
import { dispatchSupplierTransaction } from './digiflazz.transaction.service';

export class DigiflazzService {
  constructor(private readonly client: DigiflazzPort = defaultDigiflazzClient) {}

  isConfigured(): boolean {
    return this.client.isConfigured();
  }

  isPriceSyncRunning(): boolean {
    return isPriceSyncRunning();
  }

  syncPrices(triggerSource: 'CRON' | 'MANUAL' = 'CRON') {
    return runDigiflazzPriceSync(this.client, triggerSource);
  }

  purchase(params: { sku: string; destination: string; refId: string }) {
    return dispatchSupplierTransaction(params, this.client);
  }

  inquire(params: { sku: string; destination: string; refId: string }) {
    return inquireSupplierTransaction(params, this.client);
  }

  checkBalance() {
    return this.client.checkBalance();
  }

  createDeposit(params: { amount: number; bank: string; ownerName: string }): Promise<DigiflazzDepositResult> {
    if (!this.client.createDeposit) {
      return Promise.resolve({
        ok: false,
        errorMessage: 'Client Digiflazz tidak mendukung endpoint deposit',
      });
    }
    return this.client.createDeposit(params);
  }
}

export const digiflazzService = new DigiflazzService();
