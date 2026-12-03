// One time, Dec 2026: a new push key for YXL (the old private half was only kept on GitHub).
// The private half goes straight into YXL's Firebase (secret VAPID_PRIVATE_KEY, for car alerts and damage
// notifications) and into GitHub (VAPID_PRIVATE_KEY_YXL, for the fleet arrival job). It is never printed or saved
// to a file. The public half replaces the old one in the app files. Run: node tools/setup-push-key.cjs
const { execFileSync } = require('child_process'), fs = require('fs'), path = require('path');
const webpush = require(path.join(__dirname, '..', 'functions', 'node_modules', 'web-push'));
const OLD_PUBLIC = 'BDSgat8oU57pQUCVvCBBnGFLynP6cjFxbgErTGHFd2zq4vlzQc1kixFP9l82xzdo69UHAbGLiW871AhrGlsNIQc';
const FILES = [
  path.join(__dirname, '..', 'baseConfig.js'),
  path.join(__dirname, '..', 'functions', 'vapid-public.json'),
  path.join(__dirname, '..', '..', 'groomers-ykf', 'notif', 'fleet-alert.js'),
];
const { publicKey, privateKey } = webpush.generateVAPIDKeys();
const feed = (label, cmd, args) => {
  console.log('\n— ' + label);
  execFileSync(cmd, args, { input: privateKey, stdio: ['pipe', 'inherit', 'inherit'], shell: true });
};
feed('Saving the private key in YXL\'s Firebase…', 'npx', ['-y', 'firebase-tools@15.26.0', 'functions:secrets:set', 'VAPID_PRIVATE_KEY', '--project', 'skycare-yxl', '--data-file', '-']);
feed('Saving the private key on GitHub…', 'gh', ['secret', 'set', 'VAPID_PRIVATE_KEY_YXL', '--repo', 'aristihernandez-svg/groomers-ykf']);
for (const f of FILES) {
  const s = fs.readFileSync(f, 'utf8');
  if (!s.includes(OLD_PUBLIC)) { console.log('(already updated: ' + path.basename(f) + ')'); continue; }
  fs.writeFileSync(f, s.split(OLD_PUBLIC).join(publicKey));
  console.log('Updated ' + path.basename(f));
}
console.log('\n✅ Done — tell Claude it worked.');
