import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { HomePage } from '../features/analytics/HomePage';

const AnalyticsPage = lazy(() => import('../features/analytics/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })));
const CalendarPage = lazy(() => import('../features/calendar/CalendarPage').then((m) => ({ default: m.CalendarPage })));
const PayoutsPage = lazy(() => import('../features/payouts/PayoutsPage').then((m) => ({ default: m.PayoutsPage })));
const MorePage = lazy(() => import('../features/settings/MorePage').then((m) => ({ default: m.MorePage })));

export function AppRoutes() {
  return (
    <Suspense fallback={<div aria-label="Loading" className="route-loading" role="status" />}>
      <Routes>
        <Route element={<HomePage />} path="/" />
        <Route element={<CalendarPage />} path="/calendar" />
        <Route element={<AnalyticsPage />} path="/analytics" />
        <Route element={<PayoutsPage />} path="/payouts" />
        <Route element={<MorePage />} path="/more" />
        <Route element={<Navigate replace to="/" />} path="*" />
      </Routes>
    </Suspense>
  );
}
