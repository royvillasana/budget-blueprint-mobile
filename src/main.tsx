import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { registerServiceWorker } from './utils/registerServiceWorker';

const Entry = import.meta.env.VITE_BBVA_PERSONAL_PILOT === 'true'
  ? lazy(() => import('./pages/BbvaPersonalPilot'))
  : lazy(() => import('./App'));

createRoot(document.getElementById("root")!).render(
  <Suspense fallback={<p role="status">Abriendo RialNexus…</p>}><Entry /></Suspense>,
);

registerServiceWorker();
