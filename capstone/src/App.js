import React, { useEffect, useState } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';

import AdminDashboard from './components/AdminDashboard';
import AdminStudentProgress from './components/AdminStudentProgress';
import AdminTopAchievers from './components/AdminTopAchievers';
import AdminActivityLog from './components/AdminActivityLog';
import TeacherDashboard from './components/TeacherDashboard';
import TeacherStudentProgress from './components/TeacherStudentProgress';
import TeacherTopAchievers from './components/TeacherTopAchievers';
import TeacherActivityLog from './components/TeacherActivityLog';
import ParentDashboard from './components/ParentDashboard';
import ParentChildProgress from './components/ParentChildProgress';
import ParentActivityLog from './components/ParentActivityLog';
import StudentAnalytics from './components/StudentAnalytics';
import ScreenTimeMonitoring from './components/ScreenTimeMonitoring';
import ManageUsers from './components/ManageUsers';
import AdminIdDirectory from './components/AdminIdDirectory';
import HomePageScreen from './components/HomePageScreen';
import ResetPassword from './components/ResetPassword';
import LoginScreen from './components/LoginScreen';
import LessonQuestionManager from './components/LessonQuestionManager';
import SettingsScreen from './components/SettingsScreen';
import AnnouncementPage from './components/AnnouncementPage';
import SessionMonitor from './components/SessionMonitor';
import InitialPasswordSetup from './components/InitialPasswordSetup';
import TemporaryPasswordExperience from './components/TemporaryPasswordExperience';
import { apiUrl } from './api';
import { buildAuthHeaders, clearStoredSession } from './components/session.utils';
import RecoveryModeBanner from './components/RecoveryModeBanner';
import { RecoveryModeProvider } from './components/RecoveryModeContext';
import RecoveryAvailabilityGate from './components/RecoveryAvailabilityGate';

import './styles/Login.css';
import './styles/homePageStyles.css';
import './styles/resetpassword.css';
import './styles/parentdashboard.css';
import './styles/teacherdashboard.css';
import './styles/admindashboard.css';
import './styles/settings.css';

function DashboardRouteGate() {
  const location = useLocation();
  const navigate = useNavigate();
  const [allowed, setAllowed] = useState(false);
  const [loginStatus, setLoginStatus] = useState(() => location.state?.loginStatus || null);

  useEffect(() => {
    let active = true;
    const validate = async () => {
      const headers = buildAuthHeaders();
      if (!headers.Authorization) {
        clearStoredSession();
        navigate('/login', { replace: true, state: { sessionExpired: true } });
        return;
      }

      try {
        const response = await fetch(apiUrl('/api/session/validate'), { headers });
        const payload = response.ok ? await response.json() : null;
        if (!response.ok || !payload?.user) {
          clearStoredSession();
          navigate('/login', { replace: true, state: { sessionExpired: true } });
          return;
        }
        localStorage.setItem('loggedInUser', JSON.stringify(payload.user));
        window.dispatchEvent(new Event('session-user-updated'));
        if (active) setAllowed(true);
      } catch {
        // Keep an already verified dashboard shell visible during a transient
        // revalidation failure. Private data requests remain server-protected,
        // while the initial validation still keeps the route gated.
      }
    };

    validate();
    return () => {
      active = false;
    };
  }, [location.pathname, navigate]);

  useEffect(() => {
    if (!allowed || !location.state?.loginStatus) return;
    const nextState = { ...location.state };
    delete nextState.loginStatus;
    navigate(location.pathname, {
      replace: true,
      state: Object.keys(nextState).length > 0 ? nextState : null,
    });
  }, [allowed, location.pathname, location.state, navigate]);

  return allowed ? (
    <>
      {loginStatus?.message && (
        <div className="login-feedback-toast login-feedback-toast-success" role="status" aria-label="Login status" aria-live="polite">
          <span>{loginStatus.message}</span>
          <button
            type="button"
            aria-label="Dismiss login status"
            onClick={() => setLoginStatus(null)}
          >
            ×
          </button>
        </div>
      )}
      <TemporaryPasswordExperience>
        <Outlet />
      </TemporaryPasswordExperience>
    </>
  ) : <div className="route-loading" role="status">Loading...</div>;
}

function App() {
  return (
    <Router>
      <RecoveryModeProvider>
        <RecoveryModeBanner />
        <SessionMonitor />
        <Routes>
        <Route path="/" element={<HomePageScreen />} />
        <Route path="/login" element={<LoginScreen />} />
        <Route path="/change-password" element={<Navigate to="/login" replace />} />
        <Route path="/initial-password-setup" element={<InitialPasswordSetup />} />

        <Route element={<DashboardRouteGate />}>
          {/* Admin Routes */}
          <Route path="/admin-dashboard" element={<AdminDashboard />} />
          <Route path="/admin/student-progress" element={<AdminStudentProgress />} />
          <Route path="/admin/student-progress/:studentId" element={<StudentAnalytics />} />
          <Route path="/admin/top-achievers" element={<AdminTopAchievers />} />
          <Route path="/admin/screen-time" element={<RecoveryAvailabilityGate unavailableMessage="Screen Time reports are temporarily unavailable during recovery mode."><ScreenTimeMonitoring mode="all" /></RecoveryAvailabilityGate>} />
          <Route path="/admin/activity-log" element={<AdminActivityLog />} />
          <Route path="/admin/announcements" element={<RecoveryAvailabilityGate unavailableMessage="Announcements are temporarily unavailable during recovery mode."><AnnouncementPage mode="admin" /></RecoveryAvailabilityGate>} />
          <Route path="/admin/id-directory" element={<AdminIdDirectory />} />

          {/* Teacher Routes */}
          <Route path="/teacher-dashboard" element={<TeacherDashboard />} />
          <Route path="/teacher/student-progress" element={<TeacherStudentProgress />} />
          <Route path="/teacher/student-progress/:studentId" element={<StudentAnalytics />} />
          <Route path="/teacher/top-achievers" element={<TeacherTopAchievers />} />
          <Route path="/teacher/screen-time" element={<RecoveryAvailabilityGate unavailableMessage="Screen Time reports are temporarily unavailable during recovery mode."><ScreenTimeMonitoring mode="all" /></RecoveryAvailabilityGate>} />
          <Route path="/teacher/activity-log" element={<TeacherActivityLog />} />
          <Route path="/teacher/announcements" element={<RecoveryAvailabilityGate unavailableMessage="Announcements are temporarily unavailable during recovery mode."><AnnouncementPage mode="teacher" /></RecoveryAvailabilityGate>} />
          <Route path="/lesson-question-manager" element={<RecoveryAvailabilityGate unavailableMessage="Question and lesson editing is temporarily unavailable during recovery mode."><LessonQuestionManager /></RecoveryAvailabilityGate>} />

          {/* Parent Routes */}
          <Route path="/parent-dashboard" element={<ParentDashboard />} />
          <Route path="/parent/child-progress" element={<ParentChildProgress />} />
          <Route path="/parent/screen-time" element={<RecoveryAvailabilityGate unavailableMessage="Screen Time reports are temporarily unavailable during recovery mode."><ScreenTimeMonitoring mode="children" /></RecoveryAvailabilityGate>} />
          <Route path="/parent/activity-log" element={<ParentActivityLog />} />
          <Route path="/parent/announcements" element={<RecoveryAvailabilityGate unavailableMessage="Announcements are temporarily unavailable during recovery mode."><AnnouncementPage mode="parent" /></RecoveryAvailabilityGate>} />

          {/* Common Routes */}
          <Route path="/manage-users" element={<RecoveryAvailabilityGate unavailableMessage="Account creation and management are temporarily unavailable during recovery mode. Existing account and profile viewing remains available from monitoring pages."><ManageUsers /></RecoveryAvailabilityGate>} />
          <Route path="/settings" element={<SettingsScreen />} />

          {/* Legacy Routes (backward compatibility) */}
          <Route path="/student-progress" element={<AdminStudentProgress />} />
          <Route path="/student-progress/:studentId" element={<StudentAnalytics />} />
        </Route>
        <Route path="/reset-password" element={<RecoveryAvailabilityGate unavailableMessage="Password reset is temporarily unavailable during recovery mode. You can still sign in or use the initial-password setup flow."><ResetPassword /></RecoveryAvailabilityGate>} />
        </Routes>
      </RecoveryModeProvider>
    </Router>
  );
}

export default App;
