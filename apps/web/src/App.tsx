import { Routes, Route, Link, Navigate } from 'react-router-dom';
import PeoplePage from './pages/PeoplePage';
import PersonDetailPage from './pages/PersonDetailPage';
import RecentTradesPage from './pages/RecentTradesPage';

export default function App() {
  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand">copytrade</Link>
          <nav className="topnav">
            <Link to="/">People</Link>
            <Link to="/trades">Recent trades</Link>
          </nav>
        </div>
      </header>
      <main className="main">
        <Routes>
          <Route path="/" element={<PeoplePage />} />
          <Route path="/people" element={<Navigate to="/" replace />} />
          <Route path="/people/:slug" element={<PersonDetailPage />} />
          <Route path="/trades" element={<RecentTradesPage />} />
        </Routes>
      </main>
    </div>
  );
}
