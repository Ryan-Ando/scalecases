import 'dotenv/config';   // first, so modules that read env at import see .env values
import express from 'express';
import cors from 'cors';
import authRoutes, { requireLogin } from './routes/auth.js';
import facebookRoutes from './routes/facebook.js';
import stateRoutes from './routes/state.js';
import { NICHE, isLaw } from './niche.js';

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  exposedHeaders: ['X-Stale-Minutes', 'X-FB-Failed-Accounts'],
}));
if(isLaw){
  const {receiveStage}=await import('./hyrosStageProbe.js');
  app.post('/hooks/hyros/stage',express.raw({type:()=>true,limit:'256kb',inflate:false}),receiveStage);
}
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));

app.use('/api', requireLogin);
app.use('/api/auth', authRoutes);
if(isLaw) app.get('/api/stage-diagnostics',(await import('./hyrosStageProbe.js')).stageStatus);
app.use('/api/widget', (await import('./routes/widget.js')).default);   // keyed read-only data for home-screen widgets
app.use('/api/facebook', facebookRoutes);
app.use('/api/state', stateRoutes);

// The law site's integrations. The insurance niche servers never load these modules: some act
// on import (digest.js claims the Telegram bot's webhook), and none apply to those accounts.
let startSchedules = () => {};
if (isLaw) {
  const [sheets, ghl, chat, reports, launcher, variations, hyros, snapshots, digest, admanage, drive, mva] = await Promise.all([
    import('./routes/sheets.js'), import('./routes/ghl.js'), import('./routes/chat.js'), import('./routes/reports.js'),
    import('./routes/launcher.js'), import('./routes/variations.js'), import('./routes/hyros.js'),
    import('./routes/snapshots.js'), import('./routes/digest.js'), import('./routes/admanage.js'), import('./routes/drive.js'),
    import('./routes/mva.js'),
  ]);
  app.use('/api/sheets', sheets.default);
  app.use('/api/ghl', ghl.default);
  app.use('/api/chat', chat.default);
  app.use('/api/reports', reports.default);
  app.use('/api/launcher', launcher.default);
  app.use('/api/variations', variations.default);
  app.use('/api/hyros', hyros.default);
  app.use('/api/snapshots', snapshots.default);
  app.use('/api/digest', digest.default);
  app.use('/api/admanage', admanage.default);
  app.use('/api/drive', drive.default);
  app.use('/api/mva', mva.default);
  app.use('/api/mva/feedback', (await import('./mva/feedback.js')).default);   // Levi's per-ad notes (append-only)
  app.use('/api/mva/all-states', (await import('./mva/allStatesTotals.js')).default);   // bottom All-states row, its own refresh
  app.use('/api/mva/hyros-state-cpl', (await import('./mva/hyrosStateCpl.js')).default);   // Hyros spend / Hyros leads by state, today and 5D
  app.use('/api/campaigns', (await import('./routes/campaigns.js')).default);   // campaign grid (3/5/30 d) + on/off switches for the Campaigns widget
  startSchedules = () => {
    import('./mva/leadSnapshots.js').then(m=>m.startSnapshots()).catch(()=>console.warn('Lead snapshots unavailable'));
    sheets.startSpendSchedule();
    digest.startCampaignCplSchedule();
    try { mva.startMvaSchedule(); }
    catch (error) { console.error('[mva] scheduler failed to start', error); }
  };
}

app.get('/health', (_req, res) => res.json({ status: 'ok', niche: NICHE }));

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (${NICHE})`);
  startSchedules();
});
