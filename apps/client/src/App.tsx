import { Link, Route, Routes } from 'react-router-dom';
import { Home } from './pages/Home';
import { JobPage } from './pages/JobPage';

export function App() {
	return (
		<>
			<header className="appbar">
				<div className="appbar-inner">
					<Link to="/" className="brand">
						<span className="brand-mark" aria-hidden="true">
							⚙
						</span>
						INAV Cloud Build
					</Link>
					<span className="appbar-sub">Custom-built INAV firmware</span>
					<span className="appbar-spacer" />
					<Link to="/" className="appbar-link">
						New build
					</Link>
				</div>
			</header>
			<main className="page">
				<Routes>
					<Route path="/" element={<Home />} />
					<Route path="/jobs/:id" element={<JobPage />} />
					<Route
						path="*"
						element={
							<div className="card">
								<div className="card-head">
									<h1>Page not found</h1>
								</div>
								<Link to="/" className="btn btn-primary">
									Back to firmware selection
								</Link>
							</div>
						}
					/>
				</Routes>
			</main>
		</>
	);
}
