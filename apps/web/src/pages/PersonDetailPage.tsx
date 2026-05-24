import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  fetchPerson,
  fetchPersonTrades,
  formatUsd,
  formatDate,
  daysAgo,
  personSubtitle,
  PERSON_TYPE_LABEL,
  PERSON_TYPE_COLOR,
  SOURCE_LABEL,
  type Person,
  type Filing,
  type Trade,
} from '../lib/api';

export default function PersonDetailPage() {
  const { slug } = useParams<{ slug: string }>();
  const [person, setPerson] = useState<Person | null>(null);
  const [filings, setFilings] = useState<Filing[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [tradesTotal, setTradesTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!slug) return;
    setLoading(true);
    setError(null);
    Promise.all([fetchPerson(slug), fetchPersonTrades(slug, { limit: 200 })])
      .then(([p, t]) => {
        setPerson(p.person);
        setFilings(p.filings);
        setTrades(t.rows);
        setTradesTotal(t.total);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [slug]);

  if (loading) return <div className="page"><div className="empty">Loading…</div></div>;
  if (error) return <div className="page"><div className="error">{error}</div></div>;
  if (!person) return <div className="page"><div className="empty">Not found.</div></div>;

  return (
    <div className="page">
      <Link to="/" className="back">← Back to people</Link>

      <div className="person-header">
        <div>
          <div className="person-header-name">{person.full_name}</div>
          <div className="person-header-sub">
            <span
              className="type-pill"
              style={{
                backgroundColor: `${PERSON_TYPE_COLOR[person.person_type]}22`,
                color: PERSON_TYPE_COLOR[person.person_type],
              }}
            >
              {PERSON_TYPE_LABEL[person.person_type]}
            </span>
            <span className="muted">{personSubtitle(person)}</span>
            {person.official_url && (
              <a className="muted" href={person.official_url} target="_blank" rel="noreferrer">
                official ↗
              </a>
            )}
          </div>
        </div>
        <div className="person-header-stats">
          <KV label="Trades (30d)" value={person.trades_30d || '—'} />
          <KV label="Trades (90d)" value={person.trades_90d || '—'} />
          <KV label="Trades (all)" value={person.total_trades || '—'} />
          <KV label="Volume (30d)" value={formatUsd(person.volume_30d_usd)} />
          <KV label="Volume (all)" value={formatUsd(person.total_volume_usd)} />
          <KV label="Distinct tickers" value={person.distinct_tickers || '—'} />
          <KV label="Last traded" value={daysAgo(person.last_trade_date)} />
        </div>
      </div>

      <h2>Trades ({tradesTotal})</h2>
      {trades.length === 0 ? (
        <div className="empty">
          No trades on record yet. This person has filings but no extracted trade rows —
          this can happen for sources that still need PDF-text extraction (House/Senate PTRs).
        </div>
      ) : (
        <div className="table-wrap">
          <table className="trades-table">
            <thead>
              <tr>
                <th>Trade date</th>
                <th>Action</th>
                <th>Ticker</th>
                <th>Asset</th>
                <th>Type</th>
                <th className="num">Shares</th>
                <th className="num">Price</th>
                <th className="num">Value</th>
                <th>Owner</th>
                <th>Source</th>
                <th>Disclosed</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((t) => (
                <tr key={t.id}>
                  <td>{formatDate(t.transaction_date)}</td>
                  <td>
                    <span className={`action ${t.transaction_type}`}>{t.transaction_type}</span>
                  </td>
                  <td>{t.ticker || '—'}</td>
                  <td className="muted">{t.asset_name}</td>
                  <td className="muted">{t.asset_type}</td>
                  <td className="num">{t.shares ? Number(t.shares).toLocaleString() : '—'}</td>
                  <td className="num">{formatUsd(t.price_per_share)}</td>
                  <td className="num">
                    {t.amount_exact
                      ? formatUsd(t.amount_exact)
                      : t.amount_min || t.amount_max
                        ? `${formatUsd(t.amount_min)} – ${formatUsd(t.amount_max)}`
                        : '—'}
                  </td>
                  <td className="muted">{t.owner}</td>
                  <td className="muted">{SOURCE_LABEL[t.source] || t.source}</td>
                  <td className="muted">{daysAgo(t.disclosure_date)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Filings ({filings.length})</h2>
      {filings.length === 0 ? (
        <div className="empty">No filings on record.</div>
      ) : (
        <div className="table-wrap">
          <table className="filings-table">
            <thead>
              <tr>
                <th>Source</th>
                <th>Source ID</th>
                <th>Filed</th>
                <th>Trades extracted</th>
                <th>Status</th>
                <th>Document</th>
              </tr>
            </thead>
            <tbody>
              {filings.map((f) => (
                <tr key={f.id}>
                  <td>{SOURCE_LABEL[f.source] || f.source}</td>
                  <td className="muted">{f.source_filing_id}</td>
                  <td>{formatDate(f.filed_at)}</td>
                  <td className="num">{f.trades_extracted_count}</td>
                  <td>
                    {f.processing_error ? (
                      <span className="action sell">error</span>
                    ) : f.processed_at ? (
                      <span className="action buy">processed</span>
                    ) : (
                      <span className="action exchange">pending</span>
                    )}
                  </td>
                  <td>
                    {f.document_url ? (
                      <a href={f.document_url} target="_blank" rel="noreferrer">
                        open ↗
                      </a>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function KV({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="kv">
      <div className="kv-label">{label}</div>
      <div className="kv-value">{value}</div>
    </div>
  );
}
