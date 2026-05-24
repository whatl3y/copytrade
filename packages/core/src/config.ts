export default {
  logger: {
    level: process.env.LOG_LEVEL || 'info',
  },

  postgres: {
    url: process.env.DATABASE_URL,
  },

  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  },

  server: {
    host: process.env.HOST || 'http://localhost:8000',
    port: Number(process.env.PORT) || 8000,
    corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5174')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },

  resque: {
    secForm4: process.env.RESQUE_SEC_FORM4_QUEUE || 'copytrade_sec_form4',
    housePtr: process.env.RESQUE_HOUSE_PTR_QUEUE || 'copytrade_house_ptr',
    senatePtr: process.env.RESQUE_SENATE_PTR_QUEUE || 'copytrade_senate_ptr',
    courtListener: process.env.RESQUE_COURTLISTENER_QUEUE || 'copytrade_courtlistener',
    stats: process.env.RESQUE_STATS_QUEUE || 'copytrade_stats',
    default: process.env.RESQUE_QUEUE || 'copytrade_default',

    getTiers(): { high: string[]; medium: string[]; low: string[] } {
      return {
        high: [this.secForm4],
        medium: [this.senatePtr, this.housePtr],
        low: [this.courtListener, this.stats, this.default],
      };
    },

    getAllQueues(): string[] {
      return [
        this.secForm4,
        this.senatePtr,
        this.housePtr,
        this.courtListener,
        this.stats,
        this.default,
      ];
    },
  },

  sources: {
    secUserAgent: process.env.SEC_USER_AGENT || 'Copytrade Research contact@example.com',
    fetchSecForm4IntervalMs: Number(process.env.FETCH_SEC_FORM4_INTERVAL_MS) || 60_000,
    fetchHousePtrIntervalMs: Number(process.env.FETCH_HOUSE_PTR_INTERVAL_MS) || 60 * 60 * 1000,
    fetchSenatePtrIntervalMs: Number(process.env.FETCH_SENATE_PTR_INTERVAL_MS) || 30 * 60 * 1000,
    fetchCourtListenerIntervalMs:
      Number(process.env.FETCH_COURTLISTENER_INTERVAL_MS) || 24 * 60 * 60 * 1000,
    courtListenerToken: process.env.COURTLISTENER_TOKEN || '',
  },
};
