// One-time installer for the Scale Cases "Campaigns" iOS widget.
// Paste this into a new script in the Scriptable app and run it once.
// It downloads the widget script from the site as "Campaigns" and opens it.
const url = 'https://scalecases-client.onrender.com/widgets/campaigns.js';
const name = 'Campaigns';
const code = await new Request(url).loadString();
if (!code.includes('/api/campaigns/grid')) throw new Error('Download failed; open the URL in Safari to check it loads.');
const fm = FileManager.iCloud();
fm.writeString(fm.joinPath(fm.documentsDirectory(), name + '.js'), code);
const a = new Alert();
a.title = 'Installed';
a.message = 'The script "' + name + '" is now in Scriptable. Run it once to log in (the Hyros CPL login is reused if you have it), then add a Scriptable widget to the home screen and pick "' + name + '". Tap the widget to open the full view with the On/Off switches.';
a.addAction('Open it');
await a.present();
Safari.open('scriptable:///run?scriptName=' + encodeURIComponent(name));
Script.complete();
