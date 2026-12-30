import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { Layout } from "@/components/layout/Layout";

// Chaque page se charge à sa première visite
const Dashboard = lazy(async () => ({ default: (await import("@/pages/Dashboard")).Dashboard }));
const FilesPage = lazy(async () => ({ default: (await import("@/pages/FilesPage")).FilesPage }));
const LibrariesPage = lazy(async () => ({ default: (await import("@/pages/LibrariesPage")).LibrariesPage }));
const QueuePage = lazy(async () => ({ default: (await import("@/pages/QueuePage")).QueuePage }));
const SettingsPage = lazy(async () => ({ default: (await import("@/pages/SettingsPage")).SettingsPage }));

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Dashboard />} />
        <Route path="queue" element={<QueuePage />} />
        {/* Anciennes pages fusionnées : liens et favoris redirigés */}
        <Route path="history" element={<Navigate to="/queue?tab=history" replace />} />
        <Route path="stats" element={<Navigate to="/" replace />} />
        <Route path="files" element={<FilesPage />} />
        <Route path="libraries" element={<LibrariesPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
