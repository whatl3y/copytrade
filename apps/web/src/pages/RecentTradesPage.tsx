import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchRecentTrades,
  formatUsd,
  formatDate,
  daysAgo,
  PERSON_TYPE_LABEL,
  PERSON_TYPE_COLOR,
  SOURCE_LABEL,
  type RecentTradeRow,
} from '../lib/api';

export default function RecentTradesPage() {
  const [trades, setTrades] = useState<RecentTradeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    fetchRecentTrades(200)
      .then((r) => setTrades(r.rows))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="page">
      <div className="page-header">
        <h1>Recent disclosed trades</h1>
        <p className="subtitle">
          All sources, newest disclosures first. Click a person's name to dig into their full
          history.
        </p>
      </div>

      {error && <div className="error">{error}</div>}

      <div className="table-wrap">
        <table className="trades-table">
          <thead>
            <tr>
              <th>Person</th>
              <th>Type</th>
              <th>Trade date</th>
              <th>Action</th>
              <th>Ticker</th>
              <th>Asset</th>
              <th className="num">Value</th>
              <th>Source</th>
              <th>Disclosed</th>
            </tr>
          </thead>
          <tbody>
            {loading && trades.length === 0 ? (
              <tr>
                <td colSpan={9} className="empty">Loading…</td>
              </tr>
            ) : trades.length === 0 ? (
              <tr>
                <td colSpan={9} className="empty">
                  No trades yet. Run the scrapers to populate data.
                </td>
              </tr>
            ) : (
              trades.map((t) => (
                <tr key={t.id}>
                  <td>
                    <Link to={`/people/${t.person_slug}`} className="person-name">
                      {t.person_full_name}
                    </Link>
                  </td>
                  <td>
                    <span
                      className="type-pill"
                      style={{
                        backgroundColor: `${PERSON_TYPE_COLOR[t.person_type]}22`,
                        color: PERSON_TYPE_COLOR[t.person_type],
                      }}
                    >
                      {PERSON_TYPE_LABEL[t.person_type]}
                    </span>
                  </td>
                  <td>{formatDate(t.transaction_date)}</td>
                  <td>
                    <span className={`action ${t.transaction_type}`}>{t.transaction_type}</span>
                  </td>
                  <td>{t.ticker || '—'}</td>
                  <td className="muted">{t.asset_name}</td>
                  <td className="num">
                    {t.amount_exact
                      ? formatUsd(t.amount_exact)
                      : t.amount_min || t.amount_max
                        ? `${formatUsd(t.amount_min)} – ${formatUsd(t.amount_max)}`
                        : '—'}
                  </td>
                  <td className="muted">{SOURCE_LABEL[t.source] || t.source}</td>
                  <td className="muted">{daysAgo(t.disclosure_date)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
