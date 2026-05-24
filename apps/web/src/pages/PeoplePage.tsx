import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchOverview,
  fetchPeople,
  formatUsd,
  daysAgo,
  personSubtitle,
  PERSON_TYPE_LABEL,
  PERSON_TYPE_COLOR,
  type OverviewStats,
  type Person,
  type PersonType,
} from '../lib/api';

const ALL_TYPES: PersonType[] = [
  'house_representative',
  'senator',
  'federal_judge',
  'supreme_court_justice',
  'executive_branch',
  'fed_official',
  'company_insider',
  'institutional_manager',
];

const ORDER_OPTIONS = [
  { value: 'last_trade_date', label: 'Most recently traded' },
  { value: 'trades_30d', label: 'Most trades (30d)' },
  { value: 'trades_90d', label: 'Most trades (90d)' },
  { value: 'total_trades', label: 'Most trades (all-time)' },
  { value: 'volume_30d_usd', label: 'Highest volume (30d)' },
  { value: 'total_volume_usd', label: 'Highest volume (all-time)' },
  { value: 'full_name', label: 'Name (A→Z)' },
] as const;

export default function PeoplePage() {
  const [overview, setOverview] = useState<OverviewStats | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [selectedTypes, setSelectedTypes] = useState<PersonType[]>([]);
  const [orderBy, setOrderBy] = useState<string>('last_trade_date');
  const [orderDir, setOrderDir] = useState<'asc' | 'desc'>('desc');
  const [activeOnly, setActiveOnly] = useState(false);
  const [hasTrades, setHasTrades] = useState(true);

  useEffect(() => {
    fetchOverview().then(setOverview).catch(() => {});
  }, []);

  useEffect(() => {
    const handle = setTimeout(() => {
      setLoading(true);
      setError(null);
      fetchPeople({
        search: search || undefined,
        personType: selectedTypes.length ? selectedTypes : undefined,
        activeWithinDays: activeOnly ? 90 : undefined,
        hasTrades,
        orderBy,
        orderDir,
        limit: 200,
      })
        .then((res) => {
          setPeople(res.rows);
          setTotal(res.total);
        })
        .catch((err) => setError(err.message))
        .finally(() => setLoading(false));
    }, 150);
    return () => clearTimeout(handle);
  }, [search, selectedTypes, orderBy, orderDir, activeOnly, hasTrades]);

  const toggleType = (t: PersonType) => {
    setSelectedTypes((curr) =>
      curr.includes(t) ? curr.filter((x) => x !== t) : [...curr, t],
    );
  };

  return (
    <div className="page">
      <div className="page-header">
        <h1>Who's trading</h1>
        <p className="subtitle">
          People legally required to disclose securities trades. Click a row to see what they
          bought and sold.
        </p>
      </div>

      <StatBar overview={overview} />

      <div className="filters">
        <input
          className="search"
          placeholder="Search by name…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="type-chips">
          {ALL_TYPES.map((t) => (
            <button
              key={t}
              type="button"
              className={`chip ${selectedTypes.includes(t) ? 'active' : ''}`}
              style={
                selectedTypes.includes(t)
                  ? { borderColor: PERSON_TYPE_COLOR[t], backgroundColor: `${PERSON_TYPE_COLOR[t]}22` }
                  : undefined
              }
              onClick={() => toggleType(t)}
            >
              <span className="dot" style={{ backgroundColor: PERSON_TYPE_COLOR[t] }} />
              {PERSON_TYPE_LABEL[t]}
            </button>
          ))}
        </div>
        <label className="toggle">
          <input
            type="checkbox"
            checked={hasTrades}
            onChange={(e) => setHasTrades(e.target.checked)}
          />
          Has trades
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            checked={activeOnly}
            onChange={(e) => setActiveOnly(e.target.checked)}
          />
          Active in last 90 days
        </label>
        <select
          className="select"
          value={orderBy}
          onChange={(e) => setOrderBy(e.target.value)}
        >
          {ORDER_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="dir-btn"
          onClick={() => setOrderDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
        >
          {orderDir === 'asc' ? '▲' : '▼'}
        </button>
      </div>

      {error && <div className="error">{error}</div>}

      <div className="table-wrap">
        <table className="people-table">
          <thead>
            <tr>
              <th>Person</th>
              <th>Type</th>
              <th>Detail</th>
              <th className="num">Trades 30d</th>
              <th className="num">Trades 90d</th>
              <th className="num">Total trades</th>
              <th className="num">Volume 30d</th>
              <th className="num">Volume total</th>
              <th>Last traded</th>
            </tr>
          </thead>
          <tbody>
            {loading && people.length === 0 ? (
              <tr>
                <td colSpan={9} className="empty">Loading…</td>
              </tr>
            ) : people.length === 0 ? (
              <tr>
                <td colSpan={9} className="empty">
                  No people match these filters yet. Run the scrapers to populate data
                  (<code>pnpm fetch:secform4</code>, <code>pnpm fetch:houseptr</code>,
                  <code>pnpm fetch:senateptr</code>, <code>pnpm fetch:courtlistener</code>).
                </td>
              </tr>
            ) : (
              people.map((p) => <PersonRow key={p.id} person={p} />)
            )}
          </tbody>
        </table>
      </div>

      <div className="footer-stats">
        Showing {people.length} of {total} people
      </div>
    </div>
  );
}

function PersonRow({ person }: { person: Person }) {
  return (
    <tr className="person-row">
      <td>
        <Link to={`/people/${person.slug}`} className="person-name">
          {person.full_name}
        </Link>
      </td>
      <td>
        <span
          className="type-pill"
          style={{
            backgroundColor: `${PERSON_TYPE_COLOR[person.person_type]}22`,
            color: PERSON_TYPE_COLOR[person.person_type],
          }}
        >
          {PERSON_TYPE_LABEL[person.person_type]}
        </span>
      </td>
      <td className="muted">{personSubtitle(person)}</td>
      <td className="num">{person.trades_30d || '—'}</td>
      <td className="num">{person.trades_90d || '—'}</td>
      <td className="num">{person.total_trades || '—'}</td>
      <td className="num">{formatUsd(person.volume_30d_usd)}</td>
      <td className="num">{formatUsd(person.total_volume_usd)}</td>
      <td className="muted">{daysAgo(person.last_trade_date)}</td>
    </tr>
  );
}

function StatBar({ overview }: { overview: OverviewStats | null }) {
  const byType = useMemo(() => {
    if (!overview) return [];
    return overview.by_type.slice().sort((a, b) => b.trades - a.trades);
  }, [overview]);

  return (
    <div className="stats">
      <div className="stat-card">
        <div className="stat-label">Total trades tracked</div>
        <div className="stat-value">{overview ? overview.total_trades.toLocaleString() : '…'}</div>
      </div>
      <div className="stat-card">
        <div className="stat-label">Disclosed volume</div>
        <div className="stat-value">
          {overview ? formatUsd(overview.total_volume_usd) : '…'}
        </div>
      </div>
      <div className="stat-card">
        <div className="stat-label">Last trade ingested</div>
        <div className="stat-value">{overview ? daysAgo(overview.last_trade_at) : '…'}</div>
      </div>
      <div className="stat-card stat-people">
        <div className="stat-label">People by type</div>
        <div className="stat-people-grid">
          {byType.map((row) => (
            <div key={row.person_type} className="stat-people-item">
              <span
                className="dot"
                style={{ backgroundColor: PERSON_TYPE_COLOR[row.person_type] }}
              />
              <span className="muted">{PERSON_TYPE_LABEL[row.person_type]}</span>
              <span>{row.people}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
