// EAS runs this before installing packages. Do not log the file or parser errors.
const { readFileSync } = require('node:fs');

function validateFirebase(config) {
  if (config?.private_key || config?.type === 'service_account') {
    throw new Error('Never use a service account as the Android client configuration.');
  }
  const info = config?.project_info;
  if (info?.project_id !== 'nine-below' || info.project_number !== '480561997054') {
    throw new Error('Expected the Nine Below Firebase project.');
  }
  const client = config.client?.find(item =>
    item.client_info?.android_client_info?.package_name === 'com.potterwell.ninebelow');
  if (!client?.client_info?.mobilesdk_app_id?.startsWith('1:480561997054:android:')
      || !client.api_key?.some(item => item.current_key)) {
    throw new Error('Missing Firebase Android client for com.potterwell.ninebelow.');
  }
}

if (require.main === module && process.env.EAS_BUILD_PLATFORM === 'android') {
  let config;
  try {
    config = JSON.parse(readFileSync(process.env.GOOGLE_SERVICES_JSON, 'utf8'));
  } catch {
    throw new Error('Set GOOGLE_SERVICES_JSON to the Firebase Android client file in this EAS environment.');
  }
  validateFirebase(config);
  console.log('Nine Below Android Firebase configuration verified.');
}

module.exports = { validateFirebase };
