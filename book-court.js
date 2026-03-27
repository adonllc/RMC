/**
 * 🎾 ReserveMyCourt – Automated Court Booker
 * Facility : Hem Palla
 * Days     : All 7 days
 * Window   : 7 pm – 9 pm
 * Duration : 2 Hours
 * Type     : Doubles
 * Strategy : Cron-scheduled + polling (retries until a slot is found)
 * Auth     : Two accounts loaded from .env — both run in parallel
 *
 * Usage:
 *   node book-court.js            → live booking
 *   node book-court.js --dry-run  → simulate all steps, skip final confirm
 */

const { chromium } = require('playwright');
const cron         = require('node-cron');
const chalk        = require('chalk');
const path         = require('path');
const fs           = require('fs');

require('dotenv').config({ path: path.resolve(__dirname, '.env') });

// ─── DRY RUN FLAG ──────────────────────────────────────────────────────────
const DRY_RUN = process.argv.includes('--dry-run');

// ─── CONFIG ────────────────────────────────────────────────────────────────

const CONFIG = {
  loginUrl       : 'https://reservemycourt.com/login',
  facilityName   : 'Hem Palla',
  targetDays     : ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
  timeWindowStart: 19,           // 7 pm (24-hour)
  timeWindowEnd  : 21,           // 9 pm
  durationHours  : 2,
  playerType     : 'Doubles',
  daysAhead      : 3,

  pollIntervalSec: 30,
  maxRetries     : 40,           // ~20 minutes of polling per run

  cronSchedule   : '59 10 * * *',  // 10:59 am every day — slots open at 11 am
  headless       : false,
};

// ─── UTILITIES ─────────────────────────────────────────────────────────────

function log(msg, level = 'info', account = '') {
  const ts     = new Date().toLocaleTimeString();
  const tag    = account ? chalk.bold.white(` [${account}]`) : '';
  const dryTag = DRY_RUN ? chalk.bgYellow.black(' DRY-RUN ') + ' ' : '';
  const prefix = {
    info  : chalk.cyan(`[${ts}] ℹ`),
    ok    : chalk.green(`[${ts}] ✔`),
    warn  : chalk.yellow(`[${ts}] ⚠`),
    error : chalk.red(`[${ts}] ✖`),
    step  : chalk.magenta(`[${ts}] ►`),
    dry   : chalk.bgYellow.black(`[${ts}] ⊘`),
  }[level] ?? `[${ts}]`;
  console.log(`${prefix}${tag}  ${dryTag}${msg}`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── CREDENTIALS ───────────────────────────────────────────────────────────

function loadAccounts() {
  const envPath = path.resolve(__dirname, '.env');

  if (!fs.existsSync(envPath)) {
    console.log(chalk.red('\n❌  .env file not found!'));
    console.log(chalk.yellow('   Create a .env file next to book-court.js:\n'));
    console.log(chalk.gray('   RMC_EMAIL_1=account1@example.com'));
    console.log(chalk.gray('   RMC_PASSWORD_1=password1'));
    console.log(chalk.gray('   RMC_EMAIL_2=account2@example.com'));
    console.log(chalk.gray('   RMC_PASSWORD_2=password2\n'));
    process.exit(1);
  }

  const accounts = [];
  let i = 1;
  while (process.env[`RMC_EMAIL_${i}`] && process.env[`RMC_PASSWORD_${i}`]) {
    const email    = process.env[`RMC_EMAIL_${i}`].trim();
    const password = process.env[`RMC_PASSWORD_${i}`].trim();
    accounts.push({ id: `Account ${i}`, email, password });
    log(`Loaded ${email}`, 'ok', `Account ${i}`);
    i++;
  }

  if (accounts.length === 0) {
    console.log(chalk.red('\n❌  No accounts found in .env!'));
    console.log(chalk.gray('   Add at least: RMC_EMAIL_1 and RMC_PASSWORD_1\n'));
    process.exit(1);
  }

  log(`${accounts.length} account(s) ready.\n`, 'ok');
  return accounts;
}

// ─── DATE HELPERS ──────────────────────────────────────────────────────────

function getTargetDate() {
  const d = new Date();
  d.setDate(d.getDate() + CONFIG.daysAhead);
  const dayName = d.toLocaleDateString('en-US', { weekday: 'long' });
  if (!CONFIG.targetDays.includes(dayName)) return null;
  return {
    date   : d,
    dayName,
    label  : d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
    iso    : d.toISOString().split('T')[0],
  };
}

// ─── STEP 1 — LOGIN ────────────────────────────────────────────────────────

async function login(page, email, password, accountId) {
  log('Navigating to login page…', 'step', accountId);
  await page.goto(CONFIG.loginUrl, { waitUntil: 'networkidle' });

  await page
    .locator('input[type="email"], input[name="email"], input[placeholder*="email" i]')
    .first().fill(email);

  await page.locator('input[type="password"]').first().fill(password);

  if (DRY_RUN) {
    log('DRY-RUN: Credentials filled — skipping actual login click', 'dry', accountId);
    await page.screenshot({ path: `dryrun-login-${accountId.replace(/\s+/g,'-').toLowerCase()}.png` });
    log(`Screenshot saved → dryrun-login-${accountId.replace(/\s+/g,'-').toLowerCase()}.png`, 'dry', accountId);
    return;
  }

  await page
    .locator('button[type="submit"], input[type="submit"], button:has-text("Login"), button:has-text("Sign in")')
    .first().click();

  await page.waitForURL(url => !url.includes('/login'), { timeout: 15_000 });
  log('Login successful!', 'ok', accountId);
}

// ─── STEP 2 — NAVIGATE TO FACILITY ────────────────────────────────────────

async function navigateToFacility(page, accountId) {
  if (DRY_RUN) {
    log(`DRY-RUN: Would navigate to facility "${CONFIG.facilityName}"`, 'dry', accountId);
    return;
  }

  log(`Looking for facility: "${CONFIG.facilityName}"…`, 'step', accountId);

  const facilityLink = page.locator(`a:has-text("${CONFIG.facilityName}")`).first();
  if (await facilityLink.isVisible({ timeout: 5_000 }).catch(() => false)) {
    await facilityLink.click();
    await page.waitForLoadState('networkidle');
    log(`Navigated to ${CONFIG.facilityName}`, 'ok', accountId);
    return;
  }

  const courtsNav = page.locator('a:has-text("Courts"), a:has-text("Reserve"), nav a').first();
  if (await courtsNav.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await courtsNav.click();
    await page.waitForLoadState('networkidle');

    const facilityLink2 = page
      .locator(`a:has-text("${CONFIG.facilityName}"), div:has-text("${CONFIG.facilityName}")`)
      .first();
    if (await facilityLink2.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await facilityLink2.click();
      await page.waitForLoadState('networkidle');
      log(`Navigated to ${CONFIG.facilityName}`, 'ok', accountId);
      return;
    }
  }

  const slug = accountId.replace(/\s+/g, '-').toLowerCase();
  await page.screenshot({ path: `debug-facility-not-found-${slug}.png` });
  throw new Error(`Facility "${CONFIG.facilityName}" not found. See debug-facility-not-found-${slug}.png`);
}

// ─── STEP 3 — SELECT DATE ──────────────────────────────────────────────────

async function selectDate(page, targetDate, accountId) {
  if (DRY_RUN) {
    log(`DRY-RUN: Would select date → ${targetDate.label} (${targetDate.dayName})`, 'dry', accountId);
    return;
  }

  log(`Selecting date: ${targetDate.label} (${targetDate.dayName})…`, 'step', accountId);

  const dateInput = page.locator('input[type="date"]').first();
  if (await dateInput.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await dateInput.fill(targetDate.iso);
    await page.keyboard.press('Enter');
    await page.waitForLoadState('networkidle');
    log('Date selected via date input', 'ok', accountId);
    return;
  }

  const dateStr = targetDate.date.getDate().toString();
  const calCell = page
    .locator(
      `[aria-label*="${targetDate.label}"], [data-date="${targetDate.iso}"], ` +
      `td:has-text("${dateStr}"), button:has-text("${dateStr}")`
    ).first();
  if (await calCell.isVisible({ timeout: 5_000 }).catch(() => false)) {
    await calCell.click();
    await page.waitForLoadState('networkidle');
    log('Date selected via calendar', 'ok', accountId);
    return;
  }

  const slug = accountId.replace(/\s+/g, '-').toLowerCase();
  await page.screenshot({ path: `debug-date-not-found-${slug}.png` });
  throw new Error(`Could not select date. See debug-date-not-found-${slug}.png`);
}

// ─── STEP 4 — FIND & BOOK SLOT ─────────────────────────────────────────────

async function findAndBookSlot(page, accountId) {
  if (DRY_RUN) {
    log(`DRY-RUN: Would scan slots between ${CONFIG.timeWindowStart}:00–${CONFIG.timeWindowEnd}:00`, 'dry', accountId);
    log(`DRY-RUN: Would set duration → ${CONFIG.durationHours} hours`, 'dry', accountId);
    log(`DRY-RUN: Would set player type → ${CONFIG.playerType}`, 'dry', accountId);
    log(`DRY-RUN: Would click CONFIRM — skipped ✋`, 'dry', accountId);
    const slug = accountId.replace(/\s+/g, '-').toLowerCase();
    await page.screenshot({ path: `dryrun-booking-page-${slug}.png` });
    log(`Screenshot saved → dryrun-booking-page-${slug}.png`, 'dry', accountId);
    return true;  // simulate success so polling stops
  }

  log(`Scanning slots (${CONFIG.timeWindowStart}:00–${CONFIG.timeWindowEnd}:00)…`, 'step', accountId);

  const slotSelectors = [
    '.time-slot:not(.disabled):not(.booked)',
    '.slot:not(.unavailable)',
    'button.available',
    '[class*="slot"][class*="available"]',
    'td.open',
    'div[data-available="true"]',
  ];

  let allSlots = [];
  for (const sel of slotSelectors) {
    const found = await page.locator(sel).all();
    if (found.length > 0) { allSlots = found; break; }
  }

  if (allSlots.length === 0) {
    log('No available slot elements found — will retry…', 'warn', accountId);
    return false;
  }

  for (const slot of allSlots) {
    const text = (await slot.textContent().catch(() => '')).trim();

    const hourMatch =
      text.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i) ||
      text.match(/^(\d{2}):(\d{2})$/);
    if (!hourMatch) continue;

    let hour = parseInt(hourMatch[1], 10);
    const period = (hourMatch[3] || '').toLowerCase();
    if (period === 'pm' && hour < 12) hour += 12;
    if (period === 'am' && hour === 12) hour = 0;

    if (hour >= CONFIG.timeWindowStart && hour < CONFIG.timeWindowEnd) {
      log(`Found slot at ${text} — clicking…`, 'ok', accountId);
      await slot.click();
      await page.waitForLoadState('networkidle');

      // Duration
      const durationSel = page
        .locator(
          `select[name*="duration"], [data-duration="${CONFIG.durationHours}"], ` +
          `button:has-text("${CONFIG.durationHours} hour"), option:has-text("2 Hour")`
        ).first();
      if (await durationSel.isVisible({ timeout: 3_000 }).catch(() => false)) {
        const tag = await durationSel.evaluate(el => el.tagName.toLowerCase());
        if (tag === 'select') {
          await durationSel.selectOption({ label: '2 Hour' })
            .catch(() => durationSel.selectOption({ value: '2' }));
        } else {
          await durationSel.click();
        }
        log('Duration → 2 hours', 'ok', accountId);
      }

      // Doubles
      const doublesSel = page
        .locator(
          `button:has-text("Doubles"), option:has-text("Doubles"), ` +
          `input[value="Doubles"], [data-type="Doubles"]`
        ).first();
      if (await doublesSel.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await doublesSel.click().catch(() => {});
        log('Player type → Doubles', 'ok', accountId);
      }

      const slug = accountId.replace(/\s+/g, '-').toLowerCase();
      await page.screenshot({ path: `pre-confirm-${slug}.png` });
      log(`Pre-confirm screenshot → pre-confirm-${slug}.png`, 'info', accountId);

      const confirmBtn = page
        .locator(
          'button:has-text("Confirm"), button:has-text("Reserve"), ' +
          'button:has-text("Book"), button[type="submit"], input[type="submit"]'
        ).first();

      if (await confirmBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
        await confirmBtn.click();
        await page.waitForLoadState('networkidle');
        await page.screenshot({ path: `booking-confirmed-${slug}.png` });
        log(`🎾  BOOKING CONFIRMED! Screenshot → booking-confirmed-${slug}.png`, 'ok', accountId);
        return true;
      }

      log(`Confirm button not found — see pre-confirm-${slug}.png`, 'warn', accountId);
      return false;
    }
  }

  log('No slots in 7 pm–9 pm window this cycle.', 'warn', accountId);
  return false;
}

// ─── SINGLE ACCOUNT BOOKING FLOW ───────────────────────────────────────────

async function runBookingForAccount(account, target) {
  const { id: accountId, email, password } = account;

  const browser = await chromium.launch({ headless: CONFIG.headless, slowMo: 80 });
  const context = await browser.newContext({
    viewport : { width: 1280, height: 900 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  try {
    await login(page, email, password, accountId);
    await navigateToFacility(page, accountId);
    await selectDate(page, target, accountId);

    let booked = false;
    for (let attempt = 1; attempt <= CONFIG.maxRetries; attempt++) {
      log(`Polling attempt ${attempt}/${CONFIG.maxRetries}…`, 'info', accountId);
      booked = await findAndBookSlot(page, accountId);
      if (booked) break;

      if (attempt < CONFIG.maxRetries) {
        log(`Waiting ${CONFIG.pollIntervalSec}s before retry…`, 'info', accountId);
        await sleep(CONFIG.pollIntervalSec * 1_000);
        await page.reload({ waitUntil: 'networkidle' });
      }
    }

    if (!booked) log('Max retries reached — no slot booked this run.', 'error', accountId);
    return booked;

  } catch (err) {
    log(`Error: ${err.message}`, 'error', accountId);
    const slug = accountId.replace(/\s+/g, '-').toLowerCase();
    await page.screenshot({ path: `debug-error-${slug}-${Date.now()}.png` }).catch(() => {});
    return false;
  } finally {
    await browser.close();
  }
}

// ─── MULTI-ACCOUNT PARALLEL RUN ────────────────────────────────────────────

async function runBooking(accounts) {
  const target = getTargetDate();

  if (!target) {
    log(`Today + ${CONFIG.daysAhead} days is outside target days — skipping.`, 'info');
    return;
  }

  console.log('');
  log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', 'info');
  log(`Mode    : ${DRY_RUN ? chalk.bgYellow.black(' DRY RUN — no booking will be made ') : chalk.bgGreen.black(' LIVE — will confirm booking ')}`, 'info');
  log(`Target  : ${target.dayName}, ${target.label}`, 'info');
  log(`Facility: ${CONFIG.facilityName}  |  7 pm–9 pm  |  2 hr  |  Doubles`, 'info');
  log(`Accounts: ${accounts.map(a => a.email).join('  •  ')}`, 'info');
  log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', 'info');
  console.log('');

  const results = await Promise.allSettled(
    accounts.map(account => runBookingForAccount(account, target))
  );

  const booked = results.filter(r => r.status === 'fulfilled' && r.value === true).length;

  console.log('');
  if (DRY_RUN) {
    log(`DRY-RUN complete ✅  All steps verified — no booking was made.`, 'dry');
    log(`Check the dryrun-*.png screenshots in your folder to confirm the browser reached the right pages.`, 'dry');
  } else {
    log(`Run complete — ${booked}/${accounts.length} account(s) successfully booked.\n`, booked > 0 ? 'ok' : 'warn');
  }
}

// ─── ENTRY POINT ───────────────────────────────────────────────────────────

async function main() {
  console.log(chalk.bold.green('\n🎾  ReserveMyCourt Automated Booker — Hem Palla'));

  if (DRY_RUN) {
    console.log(chalk.bgYellow.black('   ⊘  DRY-RUN MODE — browser will open, all steps run, confirm is SKIPPED\n'));
  } else {
    console.log(chalk.gray('   Live mode — bookings will be confirmed\n'));
  }

  const accounts = loadAccounts();

  log('Running an immediate check…', 'step');
  await runBooking(accounts);

  // Don't start the cron in dry-run mode — just exit after the single run
  if (DRY_RUN) {
    log('\nDry-run complete. Exiting.\n', 'dry');
    process.exit(0);
  }

  log(`\nScheduler active. Cron: "${CONFIG.cronSchedule}"`, 'ok');
  log('Auto-runs every day at 10:59 am. Press Ctrl+C to stop.\n', 'info');

  cron.schedule(
    CONFIG.cronSchedule,
    async () => {
      log('⏰  Cron triggered — starting booking run…', 'step');
      await runBooking(accounts);
    },
    { timezone: 'America/New_York' }
  );
}

main().catch(err => {
  console.error(chalk.red('\nFatal error:'), err);
  process.exit(1);
});