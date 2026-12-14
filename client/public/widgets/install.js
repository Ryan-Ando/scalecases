// One-time installer for the Scale Cases "Hyros CPL" iOS widget.
// Paste this into a new script in the Scriptable app and run it once.
// It downloads the widget script from the site as "Hyros CPL" and opens it.
const url = 'https://scalecases-client.onrender.com/widgets/hyros-cpl.js';
const name = 'Hyros CPL';
const code = await new Request(url).loadString();
if (!code.includes('hyros-state-cpl')) throw new Error('Download failed; open the URL in Safari to check it loads.');
const fm = FileManager.iCloud();
fm.writeString(fm.joinPath(fm.documentsDirectory(), name + '.js'), code);
const a = new Alert();
a.title = 'Installed';
a.message = 'The script "' + name + '" is now in Scriptable. Run it once to log in, then add a Scriptable widget to the home screen and pick "' + name + '".';
a.addAction('Open it');
await a.present();
Safari.open('scriptable:///run?scriptName=' + encodeURIComponent(name));
Script.complete();
