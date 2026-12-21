import { Link, useLocation, Form, useFetcher } from "react-router";
import { useEffect, useRef, useState } from "react";
import type { AuthUser } from "../utils/auth.server";

interface LayoutProps {
  user: AuthUser;
  children: React.ReactNode;
}

export function Layout({ user, children }: LayoutProps) {
  const location = useLocation();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  // Unread notifications and POs waiting on approval, for the nav badges.
  // Loaded from a small endpoint rather than threaded through every route's
  // loader. Re-fetched on navigation so approving a PO clears the badge
  // without a refresh.
  type Counts = {
    unread: number;
    posInReview: number;
    openSpotChecks: number;
    recent: {
      id: string;
      type: string;
      message: string;
      isRead: boolean;
      createdAt: string;
      link: string | null;
    }[];
  };
  const counts = useFetcher<Counts>();
  const countsLoad = counts.load;
  const watching = user.role !== "WORKER";

  // Refreshed on navigation and on a timer, so a notification raised while
  // someone sits on one page still turns up. Thirty seconds is frequent enough
  // to feel live and cheap enough to be two indexed counts and a small read.
  useEffect(() => {
    if (!watching) return;
    countsLoad("/api/notification-count");
  }, [watching, location.pathname, countsLoad]);

  useEffect(() => {
    if (!watching) return;
    const id = setInterval(() => countsLoad("/api/notification-count"), 30_000);
    return () => clearInterval(id);
  }, [watching, countsLoad]);

  const unread = counts.data?.unread ?? 0;
  const posInReview = counts.data?.posInReview ?? 0;
  const openSpotChecks = counts.data?.openSpotChecks ?? 0;
  const recent = counts.data?.recent ?? [];

  // Draw the eye when something new arrives. `seen` starts unset so the first
  // load does not flash: arriving on a page with three unread is not an event.
  const [bellOpen, setBellOpen] = useState(false);
  const [flash, setFlash] = useState(false);
  const seen = useRef<number | null>(null);
  useEffect(() => {
    if (counts.data === undefined) return;
    const previous = seen.current;
    seen.current = unread;
    if (previous === null || unread <= previous) return;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 6000);
    return () => clearTimeout(t);
  }, [unread, counts.data]);

  // Close the menu on navigation, so following a link does not leave it open
  // over the next page.
  useEffect(() => setBellOpen(false), [location.pathname]);

  const markRead = (id: string) =>
    counts.submit(
      { intent: "mark-read", notificationId: id },
      { method: "post", action: "/api/notification-count" },
    );
  const markAllRead = () =>
    counts.submit(
      { intent: "mark-all-read" },
      { method: "post", action: "/api/notification-count" },
    );

  const isActive = (path: string) => {
    if (path === "/") {
      return location.pathname === "/";
    }
    return location.pathname.startsWith(path);
  };

  const closeMobileMenu = () => {
    setIsMobileMenuOpen(false);
  };

  return (
    <div className="app-container">
      {watching && (
        <NotificationBell
          unread={unread}
          recent={recent}
          open={bellOpen}
          flash={flash}
          onToggle={() => setBellOpen((v) => !v)}
          onClose={() => setBellOpen(false)}
          onMarkRead={markRead}
          onMarkAllRead={markAllRead}
        />
      )}

      {/* Mobile Header */}
      <header className="mobile-header">
        <button
          onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
          className="mobile-menu-toggle"
          aria-label="Toggle menu"
        >
          <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
            <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" />
          </svg>
        </button>
        <Link to="/" className="mobile-logo">
          <img
            src="/beast-logo.svg"
            alt="Beast Broadheads"
            className="h-8 w-auto"
          />
        </Link>
      </header>

      {/* Mobile Menu Overlay */}
      {isMobileMenuOpen && (
        <div
          className="mobile-overlay"
          onClick={closeMobileMenu}
        />
      )}

      {/* Sidebar */}
      <aside className={`sidebar ${isMobileMenuOpen ? "mobile-open" : ""}`}>
        <div className="sidebar-header">
          <Link to="/" className="sidebar-logo">
            <img
              src="/beast-logo.svg"
              alt="Beast Broadheads"
              className="h-12 w-auto"
              style={{ filter: 'brightness(0) invert(1)' }}
            />
          </Link>
        </div>

        <nav className="sidebar-nav">
          {user.role !== "WORKER" && (
            <>
              <div className="nav-section">
                <p className="nav-section-title">DASHBOARD</p>
                <Link to="/" onClick={closeMobileMenu} className={`nav-link ${isActive("/") && location.pathname === "/" ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z" />
                  </svg>
                  DASHBOARD
                </Link>
                <Link to="/ai-chat" onClick={closeMobileMenu} className={`nav-link ${isActive("/ai-chat") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M8.625 12a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 01-2.555-.337A5.972 5.972 0 015.41 20.97a5.969 5.969 0 01-.474-.065 4.48 4.48 0 00.978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25z" />
                  </svg>
                  AI CHAT
                </Link>
              </div>

              <div className="nav-section">
                <p className="nav-section-title">INVENTORY</p>
                {user.role === "ADMIN" && (
                <Link to="/po" onClick={closeMobileMenu} className={`nav-link ${isActive("/po") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25zM6.75 12h.008v.008H6.75V12zm0 3h.008v.008H6.75V15zm0 3h.008v.008H6.75V18z" />
                  </svg>
                  PURCHASE ORDERS
                  {posInReview > 0 && <span className="nav-badge">{posInReview}</span>}
                </Link>
                )}
                <Link to="/inventory" onClick={closeMobileMenu} className={`nav-link ${isActive("/inventory") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" />
                  </svg>
                  INVENTORY
                </Link>
                {user.role === "ADMIN" && (
                <Link to="/inventory-snapshots" onClick={closeMobileMenu} className={`nav-link ${isActive("/inventory-snapshots") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  INVENTORY VALUE
                </Link>
                )}
                {(user.role === "ADMIN" || user.role === "MANAGER") && (
                <Link to="/inventory/import-counts" onClick={closeMobileMenu} className={`nav-link ${isActive("/inventory/import-counts") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
                  </svg>
                  IMPORT COUNTS
                </Link>
                )}
                {(user.role === "ADMIN" || user.role === "MANAGER") && (
                <Link to="/inventory/spot-check" onClick={closeMobileMenu} className={`nav-link ${isActive("/inventory/spot-check") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M11.35 3.836c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h1.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C8.32 4.104 7.5 5.076 7.5 6.226v10.274m9.65-12.664c.374.03.748.057 1.123.08 1.226.094 2.227 1.096 2.227 2.348V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.75c0-1.252 1-2.254 2.227-2.348" />
                  </svg>
                  SPOT CHECK
                  {openSpotChecks > 0 && <span className="nav-badge">{openSpotChecks}</span>}
                </Link>
                )}
                <Link to="/skus" onClick={closeMobileMenu} className={`nav-link ${isActive("/skus") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 12h16.5m-16.5 3.75h16.5M3.75 19.5h16.5M5.625 4.5h12.75a1.875 1.875 0 010 3.75H5.625a1.875 1.875 0 010-3.75z" />
                  </svg>
                  SKUS & BOMS
                </Link>
                <Link to="/disposals" onClick={closeMobileMenu} className={`nav-link ${isActive("/disposals") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" />
                  </svg>
                  DISPOSALS
                </Link>
              </div>

              <div className="nav-section">
                <p className="nav-section-title">PRODUCTION</p>
                <Link to="/build" onClick={closeMobileMenu} className={`nav-link ${isActive("/build") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M11.42 15.17L17.25 21A2.652 2.652 0 0021 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 11-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 004.486-6.336l-3.276 3.277a3.004 3.004 0 01-2.25-2.25l3.276-3.276a4.5 4.5 0 00-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085m-1.745 1.437L5.909 7.5H4.5L2.25 3.75l1.5-1.5L7.5 4.5v1.409l4.26 4.26m-1.745 1.437l1.745-1.437m6.615 8.206L15.75 15.75M4.867 19.125h.008v.008h-.008v-.008z" />
                  </svg>
                  BUILD ELIGIBILITY
                </Link>
                <Link to="/transfers" onClick={closeMobileMenu} className={`nav-link ${isActive("/transfers") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" />
                  </svg>
                  TRANSFERS
                </Link>
              </div>
            </>
          )}

          <div className="nav-section">
            <p className="nav-section-title">TIME & LABOR</p>
            <Link to="/time-clock" onClick={closeMobileMenu} className={`nav-link ${isActive("/time-clock") ? "active" : ""}`}>
              <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              TIME CLOCK
            </Link>
            {user.role === "WORKER" && (
              <>
                <Link to="/worker-dashboard" onClick={closeMobileMenu} className={`nav-link ${isActive("/worker-dashboard") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12l8.954-8.955c.44-.439 1.152-.439 1.591 0L21.75 12M4.5 9.75v10.125c0 .621.504 1.125 1.125 1.125H9.75v-4.875c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21h4.125c.621 0 1.125-.504 1.125-1.125V9.75M8.25 21h8.25" />
                  </svg>
                  MY DASHBOARD
                </Link>
                <Link to="/worker-submit-task" onClick={closeMobileMenu} className={`nav-link ${isActive("/worker-submit-task") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                  </svg>
                  SUBMIT TASK
                </Link>
                <Link to="/my-rejected-tasks" onClick={closeMobileMenu} className={`nav-link ${isActive("/my-rejected-tasks") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
                  </svg>
                  REJECTED TASKS
                </Link>
                <Link to="/my-efficiency" onClick={closeMobileMenu} className={`nav-link ${isActive("/my-efficiency") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3v11.25A2.25 2.25 0 006 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0118 16.5h-2.25m-7.5 0h7.5m-7.5 0l-1 3m8.5-3l1 3m0 0l.5 1.5m-.5-1.5h-9.5m0 0l-.5 1.5m.75-9l3-3 2.148 2.148A12.061 12.061 0 0116.5 7.605" />
                  </svg>
                  MY EFFICIENCY
                </Link>
                <Link to="/tutorials" onClick={closeMobileMenu} className={`nav-link ${isActive("/tutorials") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />
                  </svg>
                  TUTORIALS
                </Link>
                <Link to="/schedules" onClick={closeMobileMenu} className={`nav-link ${isActive("/schedules") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5" />
                  </svg>
                  MY SCHEDULE
                </Link>
                <Link to="/time-off-request" onClick={closeMobileMenu} className={`nav-link ${isActive("/time-off-request") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5m-9-6h.008v.008H12v-.008zM12 15h.008v.008H12V15zm0 2.25h.008v.008H12v-.008zM9.75 15h.008v.008H9.75V15zm0 2.25h.008v.008H9.75v-.008zM7.5 15h.008v.008H7.5V15zm0 2.25h.008v.008H7.5v-.008zm6.75-4.5h.008v.008h-.008v-.008zm0 2.25h.008v.008h-.008V15zm0 2.25h.008v.008h-.008v-.008zm2.25-4.5h.008v.008H16.5v-.008zm0 2.25h.008v.008H16.5V15z" />
                  </svg>
                  TIME OFF REQUESTS
                </Link>
              </>
            )}
            {user.role !== "WORKER" && (
              <>
                <Link to="/forecasting" onClick={closeMobileMenu} className={`nav-link ${isActive("/forecasting") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 18L9 11.25l4.306 4.307a11.95 11.95 0 015.814-5.519l2.74-1.22m0 0l-5.94-2.28m5.94 2.28l-2.28 5.941" />
                  </svg>
                  FORECASTING
                </Link>
                <Link to="/fulfilled-orders" onClick={closeMobileMenu} className={`nav-link ${isActive("/fulfilled-orders") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 18.75a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 01-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124a17.902 17.902 0 00-3.213-9.193 2.056 2.056 0 00-1.58-.86H14.25M16.5 18.75h-2.25m0-11.177v-.958c0-.568-.422-1.048-.987-1.106a48.554 48.554 0 00-10.026 0 1.106 1.106 0 00-.987 1.106v7.635m12-6.677v6.677m0 4.5v-4.5m0 0h-12" />
                  </svg>
                  FULFILLED ORDERS
                </Link>
                <Link to="/projections" onClick={closeMobileMenu} className={`nav-link ${isActive("/projections") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z" />
                  </svg>
                  PROJECTIONS
                </Link>
                <Link to="/daily-assignments" onClick={closeMobileMenu} className={`nav-link ${isActive("/daily-assignments") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25z" />
                  </svg>
                  DAILY ASSIGNMENTS
                </Link>
                <Link to="/capacity" onClick={closeMobileMenu} className={`nav-link ${isActive("/capacity") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  PROCESS TIMES
                </Link>
              </>
            )}
          </div>

          {(user.role === "ADMIN" || user.role === "MANAGER") && (
            <div className="nav-section">
              <p className="nav-section-title">OPERATIONS</p>
              <Link to="/operations" onClick={closeMobileMenu} className={`nav-link ${isActive("/operations") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M11.42 15.17L17.25 21A2.652 2.652 0 0021 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 11-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 004.486-6.336l-3.276 3.277a3.004 3.004 0 01-2.25-2.25l3.276-3.276a4.5 4.5 0 00-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085m-1.745 1.437L5.909 7.5H4.5L2.25 3.75l1.5-1.5L7.5 4.5v1.409l4.26 4.26m-1.745 1.437l1.745-1.437m6.615 8.206L15.75 15.75M4.867 19.125h.008v.008h-.008v-.008z" />
                </svg>
                BUILD PLAN
              </Link>
              <Link to="/unfulfilled" onClick={closeMobileMenu} className={`nav-link ${isActive("/unfulfilled") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 18.75a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 01-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124a17.902 17.902 0 00-3.213-9.193 2.056 2.056 0 00-1.58-.86H14.25M16.5 18.75h-2.25m0-11.177v-.958c0-.568-.422-1.048-.987-1.106a48.554 48.554 0 00-10.026 0 1.106 1.106 0 00-.987 1.106v7.635m12-6.677v6.677m0 4.5v-4.5m0 0h-12" />
                </svg>
                UNFULFILLED
              </Link>
              <Link to="/fulfillment-plans" onClick={closeMobileMenu} className={`nav-link ${isActive("/fulfillment-plans") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25z" />
                </svg>
                GAME PLANS
              </Link>
              <Link to="/fulfillment-compare" onClick={closeMobileMenu} className={`nav-link ${isActive("/fulfillment-compare") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z" />
                </svg>
                COMPARE PLANS
              </Link>
              <Link to="/backorder" onClick={closeMobileMenu} className={`nav-link ${isActive("/backorder") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 17.25v1.007a3 3 0 01-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0115 18.257V17.25m6-12V15a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 15V5.25m18 0A2.25 2.25 0 0018.75 3H5.25A2.25 2.25 0 003 5.25m18 0V12a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 12V5.25" />
                </svg>
                BACKORDER
              </Link>
            </div>
          )}

          {(user.role === "ADMIN" || user.role === "MANAGER") && (
            <div className="nav-section">
              <p className="nav-section-title">MANAGEMENT</p>
              <Link to="/task-assignments" onClick={closeMobileMenu} className={`nav-link ${isActive("/task-assignments") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25zM6.75 12h.008v.008H6.75V12zm0 3h.008v.008H6.75V15zm0 3h.008v.008H6.75V18z" />
                </svg>
                TASK ASSIGNMENTS
              </Link>
              <Link to="/admin-submit-worker-task" onClick={closeMobileMenu} className={`nav-link ${isActive("/admin-submit-worker-task") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 7.5v3m0 0v3m0-3h3m-3 0h-3m-2.25-4.125a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zM4 19.235v-.11a6.375 6.375 0 0112.75 0v.109A12.318 12.318 0 0110.374 21c-2.331 0-4.512-.645-6.374-1.766z" />
                </svg>
                SUBMIT WORKER TASK
              </Link>
              <Link to="/process-tutorials" onClick={closeMobileMenu} className={`nav-link ${isActive("/process-tutorials") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />
                </svg>
                PROCESS TUTORIALS
              </Link>
              <Link to="/quality-control" onClick={closeMobileMenu} className={`nav-link ${isActive("/quality-control") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
                </svg>
                QUALITY CONTROL
              </Link>
              <Link to="/time-off-request" onClick={closeMobileMenu} className={`nav-link ${isActive("/time-off-request") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5m-9-6h.008v.008H12v-.008zM12 15h.008v.008H12V15zm0 2.25h.008v.008H12v-.008zM9.75 15h.008v.008H9.75V15zm0 2.25h.008v.008H9.75v-.008zM7.5 15h.008v.008H7.5V15zm0 2.25h.008v.008H7.5v-.008zm6.75-4.5h.008v.008h-.008v-.008zm0 2.25h.008v.008h-.008V15zm0 2.25h.008v.008h-.008v-.008zm2.25-4.5h.008v.008H16.5v-.008zm0 2.25h.008v.008H16.5V15z" />
                </svg>
                TIME OFF APPROVALS
              </Link>
              {user.role === "ADMIN" && (
              <Link to="/payroll" onClick={closeMobileMenu} className={`nav-link ${isActive("/payroll") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v12m-3-2.818l.879.659c1.171.879 3.07.879 4.242 0 1.172-.879 1.172-2.303 0-3.182C13.536 12.219 12.768 12 12 12c-.725 0-1.45-.22-2.003-.659-1.106-.879-1.106-2.303 0-3.182s2.9-.879 4.006 0l.415.33M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                PAYROLL
              </Link>
              )}
              <Link to="/worker-efficiency" onClick={closeMobileMenu} className={`nav-link ${isActive("/worker-efficiency") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z" />
                </svg>
                WORKER EFFICIENCY
              </Link>
              {/* Admins reach Notifications from the ADMIN section below. A
                  manager has no such section, and notifications can now be
                  addressed to one person (a spot check request, say), so they
                  need a way in too. */}
              {user.role === "MANAGER" && (
                <Link to="/notifications" onClick={closeMobileMenu} className={`nav-link ${isActive("/notifications") ? "active" : ""}`}>
                  <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
                  </svg>
                  NOTIFICATIONS
                  {unread > 0 && <span className="nav-badge">{unread}</span>}
                </Link>
              )}
            </div>
          )}

          {user.role === "ADMIN" && (
            <div className="nav-section">
              <p className="nav-section-title">ADMIN</p>
              {user.role === "ADMIN" && (
                <>
                  <Link to="/users" onClick={closeMobileMenu} className={`nav-link ${isActive("/users") ? "active" : ""}`}>
                    <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15 19.128a9.38 9.38 0 002.625.372 9.337 9.337 0 004.121-.952 4.125 4.125 0 00-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 018.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0111.964-3.07M12 6.375a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zm8.25 2.25a2.625 2.625 0 11-5.25 0 2.625 2.625 0 015.25 0z" />
                    </svg>
                    USERS
                  </Link>
                  <Link to="/schedules" onClick={closeMobileMenu} className={`nav-link ${isActive("/schedules") ? "active" : ""}`}>
                    <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5" />
                    </svg>
                    SCHEDULES
                  </Link>
                </>
              )}
              <Link to="/notifications" onClick={closeMobileMenu} className={`nav-link ${isActive("/notifications") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
                </svg>
                NOTIFICATIONS
                {unread > 0 && <span className="nav-badge">{unread}</span>}
              </Link>
              <Link to="/audit-log" onClick={closeMobileMenu} className={`nav-link ${isActive("/audit-log") ? "active" : ""}`}>
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
                </svg>
                AUDIT LOG
              </Link>
            </div>
          )}
        </nav>

        <div className="sidebar-footer">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-white">
                {user.firstName} {user.lastName}
              </p>
              <p className="text-xs text-gray-400">{user.role}</p>
            </div>
            <Form method="post" action="/logout">
              <button
                type="submit"
                className="p-2 text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg transition-colors"
                title="Sign out"
              >
                <svg fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0013.5 3h-6a2.25 2.25 0 00-2.25 2.25v13.5A2.25 2.25 0 007.5 21h6a2.25 2.25 0 002.25-2.25V15m3 0l3-3m0 0l-3-3m3 3H9" />
                </svg>
              </button>
            </Form>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main className="with-sidebar main-content">
        {children}
      </main>
    </div>
  );
}

/**
 * The bell, fixed to the top right of every page.
 *
 * Fixed rather than part of a header because this app has no desktop top bar —
 * the nav is the sidebar — and adding one would push every page down. Its
 * z-index sits above the mobile header, which is fixed at the same corner.
 */
function NotificationBell({
  unread,
  recent,
  open,
  flash,
  onToggle,
  onClose,
  onMarkRead,
  onMarkAllRead,
}: {
  unread: number;
  recent: {
    id: string;
    type: string;
    message: string;
    isRead: boolean;
    createdAt: string;
    link: string | null;
  }[];
  open: boolean;
  flash: boolean;
  onToggle: () => void;
  onClose: () => void;
  onMarkRead: (id: string) => void;
  onMarkAllRead: () => void;
}) {
  const ago = (iso: string) => {
    const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  };

  return (
    <>
      {/* Click-away. Rendered only while open so it never swallows a click. */}
      {open && <div className="fixed inset-0 z-[55]" onClick={onClose} aria-hidden />}

      <div className="fixed top-3 right-4 z-[60]">
        <button
          type="button"
          onClick={onToggle}
          aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
          className={`relative p-2 rounded-full bg-white border shadow-sm hover:bg-gray-50 transition-colors ${
            flash ? "border-red-400 ring-2 ring-red-300" : "border-gray-300"
          }`}
        >
          <svg
            className={`w-6 h-6 ${unread > 0 ? "text-gray-900" : "text-gray-500"} ${
              flash ? "animate-bounce" : ""
            }`}
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={1.5}
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0"
            />
          </svg>
          {unread > 0 && (
            <span className="absolute -top-1 -right-1 min-w-[1.25rem] h-5 px-1.5 inline-flex items-center justify-center rounded-full bg-red-500 text-white text-xs font-semibold leading-none">
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </button>

        {open && (
          <div className="absolute right-0 mt-2 w-[22rem] max-w-[calc(100vw-2rem)] bg-white border border-gray-200 rounded-lg shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2 border-b bg-gray-50">
              <span className="text-sm font-semibold">
                Notifications{unread > 0 ? ` (${unread})` : ""}
              </span>
              {unread > 0 && (
                <button
                  type="button"
                  onClick={onMarkAllRead}
                  className="text-xs text-blue-600 hover:underline"
                >
                  Mark all read
                </button>
              )}
            </div>

            <div className="max-h-96 overflow-y-auto divide-y">
              {recent.length === 0 ? (
                <p className="px-4 py-6 text-sm text-gray-500 text-center">Nothing yet.</p>
              ) : (
                recent.map((n) => {
                  const body = (
                    <>
                      <p className={`text-sm ${n.isRead ? "text-gray-600" : "text-gray-900 font-medium"}`}>
                        {n.message}
                      </p>
                      <p className="text-xs text-gray-400 mt-0.5">{ago(n.createdAt)}</p>
                    </>
                  );
                  return (
                    <div
                      key={n.id}
                      className={`px-4 py-3 ${n.isRead ? "bg-white" : "bg-blue-50"}`}
                    >
                      {n.link ? (
                        <Link
                          to={n.link}
                          onClick={() => {
                            if (!n.isRead) onMarkRead(n.id);
                            onClose();
                          }}
                          className="block hover:opacity-80"
                        >
                          {body}
                        </Link>
                      ) : (
                        body
                      )}
                      {!n.isRead && (
                        <button
                          type="button"
                          onClick={() => onMarkRead(n.id)}
                          className="mt-1 text-xs text-blue-600 hover:underline"
                        >
                          Mark read
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className="border-t bg-gray-50 px-4 py-2 flex items-center justify-between">
              <Link to="/notifications" onClick={onClose} className="text-sm text-blue-600 hover:underline">
                See all
              </Link>
              <Link
                to="/notifications?tab=settings"
                onClick={onClose}
                className="text-xs text-gray-500 hover:text-gray-700"
              >
                Settings
              </Link>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
