// Where the app gets its screens. Change SITE at cutover if the website address changes.
// The app shows whatever is published there, so a website update reaches everyone at once.
const SITE = process.env.STATION_SITE || 'https://blue-plant-0c37af110.3.azurestaticapps.net'

module.exports = { SITE, START: SITE + '/station/' }
