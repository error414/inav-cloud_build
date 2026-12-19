import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
// Roboto is bundled with the app, so no request goes to a font service.
import '@fontsource/roboto/400.css';
import '@fontsource/roboto/500.css';
import '@fontsource/roboto-mono/400.css';
import './styles.css';

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<BrowserRouter basename="/admin">
			<App />
		</BrowserRouter>
	</StrictMode>,
);
