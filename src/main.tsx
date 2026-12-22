import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import ClipMode from './components/ClipMode.tsx';
import { readClipConfig } from './game/clipConfig.ts';
import './index.css';

const clipConfig = readClipConfig();

// Clip mode (?clip=1 / ?record=1) renders its own clean vertical app.
// Without the flag the normal game boots unchanged.
createRoot(document.getElementById('root')!).render(
  clipConfig.enabled ? <ClipMode config={clipConfig} /> : <App />
);
