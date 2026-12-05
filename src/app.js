// @ts-check
/**
 * The link.apron.chat page: reads the link in its own address, shows what it
 * refers to, and offers the Apron apps that can open it. It only ever shows
 * and offers; it never opens anything by itself (SPEC.md §7).
 *
 * All markup is built with DOM calls and `textContent`: the page's CSP
 * forbids the HTML sinks (Trusted Types), because a link chooses every value.
 */
import { CREDENTIAL_KEYS, encodeValue, formatLink, formatParams, formatUri, hasCredential, LINK_ORIGIN, messageTime, parseLink, parseLocation, serverLink, signsIn, visible } from './link.js';
import { appGroups, autoOpen, blockedEntry, checkWebAppUrl, CUSTOM_PREFIX, detectPlatform, nativeStore, offersFor, selfHostable, unsupportedTransport, withCustom } from './registry.js';
import { blocked, registry } from './data.js';
import { MAX_BYTES, qrCode } from './qr.js';

/** @typedef {import('./link.js').Link} Link */
/** @typedef {import('./link.js').Reason} Reason */
/** @typedef {import('./registry.js').SavedWebApp} SavedWebApp */

/** The id of the client chosen last: the default, offered first. */
const PREFERRED_KEY = 'preferred-client';
/** Set when the viewer chose "Remember my choice": links open in the default without asking. */
const REMEMBER_KEY = 'remember-choice';
/** Self-hosted web clients the viewer added, as `SavedWebApp[]` in JSON. */
const SAVED_KEY = 'web-apps';
const REPOSITORY = 'https://github.com/apron-chat/link.apron.chat';
const SVG = 'http://www.w3.org/2000/svg';
/** The most keys passed on that the page lists; a link can carry any number. */
const MAX_EXTRA = 10;
const platform = detectPlatform(navigator);
/** @type {Record<import('./registry.js').AppGroup, string>} */
const GROUP_NAMES = { web: 'Web', ios: 'iOS', android: 'Android', macos: 'macOS', windows: 'Windows', linux: 'Linux' };

/**
 * A sign-in link, once it is out of the address bar: held here only, so the
 * page can still offer it after the viewer adds a web app. Gone with the page.
 * @type {Link | undefined}
 */
let held;

/** @type {Record<Reason, string>} */
const REASONS = {
	'no-server': "This link doesn't say which server it's for. Links inside Apron messages can leave the server out, but they only work in the app that showed them. Ask for a link made with the app's Copy link.",
	'sign-in-without-server': "This sign-in link doesn't say which server it's for, so it works only in the app that asked for it. Open it there, or ask to sign in again.",
	'exposed-credential': 'This sign-in link was sent in a form that hands its token to the site it points at, so link.apron.chat has removed it and won\'t use it. Ask to sign in again.',
	'bad-server': "The server in this link isn't a valid address.",
	'insecure-server': 'This link connects without encryption (ws://) to a server that is not on this device. Apron links allow ws:// only for localhost.',
	'bad-room': "The room in this link isn't a valid room ID.",
	'bad-message': "The message in this link isn't a valid message ID.",
	'message-without-room': 'This link has a message but no room.',
	'bad-user': "The user in this link isn't a valid user ID.",
	'not-a-link': "That isn't an Apron link.",
	'web-address': "That's a web page's address. An Apron server's address starts with wss://.",
	'already-a-link': "That's already an Apron link."
};

/** The link maker's own words, where `REASONS` speak of a link someone else made. Text in backticks is shown as code. */
/** @type {Partial<Record<Reason, string>>} */
const MAKER_REASONS = {
	'bad-server': "That isn't a server address yet. It looks like `wss://server.apron.chat`.",
	'web-address': "That's a web page's address. An Apron server's address starts with `wss://`.",
	'already-a-link': 'That’s already an Apron link. Paste it under “Have a link?” to see what it opens.',
	'insecure-server': '`ws://` is not encrypted. Use `wss://` for an encrypted transport on public networks.'
};

/** The server the link maker links to until one is typed: a real one, so its link can be copied and opened. */
const EXAMPLE_SERVER = 'wss://server.apron.chat';

/**
 * Makes an element. `attrs` are set with `setAttribute`, so they are values,
 * never code; strings among `children` become text nodes.
 * @param {string} tag
 * @param {Record<string, string | undefined>} [attrs]
 * @param {(Node | string | undefined | false)[]} children
 */
function h(tag, attrs = {}, ...children) {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attrs)) if (value !== undefined) element.setAttribute(name, value);
	for (const child of children) if (child) element.append(child);
	return element;
}

/** As `h`, for SVG elements. */
function svg(/** @type {string} */ tag, /** @type {Record<string, string>} */ attrs, /** @type {Node[]} */ ...children) {
	const element = document.createElementNS(SVG, tag);
	for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
	element.append(...children);
	return element;
}

function loadPreferred() {
	try {
		return localStorage.getItem(PREFERRED_KEY) ?? undefined;
	} catch {
		return undefined;
	}
}

function savePreferred(/** @type {string | undefined} */ id) {
	try {
		if (id) localStorage.setItem(PREFERRED_KEY, id);
		else localStorage.removeItem(PREFERRED_KEY);
	} catch {
		// Storage can be off (private windows, blocked site data); the choice is a convenience.
	}
}

function loadRemember() {
	try {
		return localStorage.getItem(REMEMBER_KEY) === '1';
	} catch {
		return false;
	}
}

function saveRemember(/** @type {boolean} */ remember) {
	try {
		if (remember) localStorage.setItem(REMEMBER_KEY, '1');
		else localStorage.removeItem(REMEMBER_KEY);
	} catch {
		// As with the default: without storage, the page asks each time.
	}
}

/** @returns {SavedWebApp[]} */
function loadSaved() {
	try {
		const saved = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]');
		return Array.isArray(saved) ? saved.filter((app) => typeof app?.url === 'string' && typeof app?.base === 'string') : [];
	} catch {
		return [];
	}
}

/** Saves the list; false when this browser keeps no site data. */
function storeSaved(/** @type {SavedWebApp[]} */ saved) {
	try {
		localStorage.setItem(SAVED_KEY, JSON.stringify(saved));
		return true;
	} catch {
		return false;
	}
}

/** A web client's address, short: its host, and its path when it has one. */
function where(/** @type {string} */ address) {
	const url = new URL(address);
	return url.pathname === '/' ? url.host : `${url.host}${url.pathname.replace(/\/$/, '')}`;
}

/** The registry, with the web clients this viewer added first. */
function allClients() {
	return withCustom(registry, loadSaved());
}

function render() {
	const credential = hasCredential(location);
	/** @type {import('./link.js').Parsed} */
	const parsed = held && !location.search && !location.hash ? { kind: 'link', link: held } : parseLocation(location);
	const main = /** @type {HTMLElement} */ (document.getElementById('app'));
	// A credential: out of the address bar, history and bookmarks before anything else.
	if (credential) history.replaceState(null, '', '/');
	if (parsed.kind === 'empty') {
		main.replaceChildren(landingView());
	} else if (parsed.kind === 'invalid') {
		main.replaceChildren(invalidView(REASONS[parsed.reason]));
	} else {
		if (signsIn(parsed.link)) held = parsed.link;
		else {
			const canonical = `/#${formatParams(parsed.link)}`;
			if (location.pathname + location.search + location.hash !== canonical) history.replaceState(null, '', canonical);
		}
		const auto = loadRemember() ? autoOpen(parsed.link, allClients(), blocked, loadPreferred()) : undefined;
		if (auto) {
			// Replaced, not pushed: Back then skips this page instead of opening the app again.
			main.replaceChildren(openingView(auto.client.name, auto.href));
			location.replace(auto.href);
			return;
		}
		main.replaceChildren(linkView(parsed.link));
	}
	main.focus({ preventScroll: true });
}

/** @param {Link} link */
function linkView(link) {
	const block = blockedEntry(link, blocked);
	const signIn = signsIn(link);
	const card = h('section', { class: 'card' }, h('h1', {}, signIn ? 'Sign in with an Apron app' : 'Open in an Apron app'), destinationView(link));

	const network = link.server.network;
	if (block) {
		card.append(notice('danger', `link.apron.chat has blocked this server: ${block.reason}`));
		if (!signIn) card.append(shareView(link, false));
		return card;
	}
	if (signIn) card.append(notice('warn', 'Continue only if you asked to sign in, or expected an invite.'));
	if (network === 'loopback') card.append(notice('warn', 'This link points at a server on your own device. Open it only if you expected it: a local server can run tools and code for you.'));
	else if (network === 'private') card.append(notice('warn', 'This link points at a server on a private network, such as a home or office network.'));

	const clients = allClients();
	const preferred = loadPreferred();
	const offers = offersFor(link, clients, platform, preferred);
	const actions = h('div', { class: 'actions' });
	const remember = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', name: 'remember' }));
	remember.checked = loadRemember();
	offers.forEach((offer, index) => {
		// No highlighted button for a local server: opening one should be a choice, not a reflex.
		const primary = index === 0 && offer.kind === 'web' && !network;
		const label = offer.kind === 'web' ? `${signIn ? 'Continue in' : 'Open in'} ${offer.client.name}` : `Get ${offer.client.name}`;
		const host = offer.kind === 'web' && offer.client.web ? where(offer.client.web.url) : new URL(offer.href).host;
		const meta = offer.kind === 'web' && offer.client.id === preferred ? `${host} · default` : host;
		const button = h('a', { class: primary ? 'button primary' : 'button', href: offer.href, rel: 'noopener noreferrer' }, h('span', {}, label), h('span', { class: 'button-meta' }, meta));
		if (offer.kind === 'web') {
			button.addEventListener('click', () => {
				savePreferred(offer.client.id);
				saveRemember(remember.checked);
			});
		}
		actions.append(button);
	});
	// Any app can claim `apron:`, so a credential never goes there; verified app links reach native apps instead.
	if (!signIn && registry.clients.some((client) => nativeStore(client, platform))) {
		actions.append(h('a', { class: 'button', href: formatUri(link) }, h('span', {}, 'Open in an installed app'), h('span', { class: 'button-meta' }, 'apron:')));
	}
	if (offers.length) {
		card.append(actions);
		// A local or private server always shows this page, so remembering doesn't apply to it.
		if (offers.some((offer) => offer.kind === 'web') && !network) {
			card.append(h('label', { class: 'remember' }, remember, h('span', {}, 'Remember my choice, and open links in it without asking')));
		}
	}
	else {
		const missing = unsupportedTransport(link, clients);
		card.append(notice('info', missing ? `No Apron app listed here supports the ${missing} transport yet. Copy the link into an app that does.` : 'No Apron app listed here can open this link yet.'));
	}

	if (selfHostable(registry).length) {
		card.append(h('details', { class: 'add-app' }, h('summary', {}, `Use your own ${selfHostable(registry)[0].name}`), webAppForm(render)));
	}
	card.append(h('p', { class: 'caution' }, 'An Apron server controls everything you see on it, including names and sign-in pages. Open links only to servers you trust.'));
	// On another device, a loopback server would be that device's own.
	card.append(shareView(link, network !== 'loopback'));
	return card;
}

/** @param {Link} link */
function destinationView(link) {
	const { server } = link;
	const rows = h('dl', { class: 'destination' });
	const row = (/** @type {string} */ term, /** @type {Node[]} */ ...details) => rows.append(h('div', { class: 'row' }, h('dt', {}, term), h('dd', {}, ...details)));

	const serverDetail = [h('div', { class: 'host' }, visible(server.host ?? server.value))];
	if (server.host) serverDetail.push(h('div', { class: 'url' }, visible(server.value, 120)));
	else serverDetail.push(h('div', { class: 'url' }, `${server.transport} transport`));
	row('Server', ...serverDetail);
	if (link.room !== undefined) row('Room', h('code', {}, visible(link.room)));
	if (link.user !== undefined) row('User', h('code', {}, visible(link.user)));
	if (link.message !== undefined) {
		const time = messageTime(link.message);
		row('Message', h('time', { datetime: time.toISOString() }, time.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })), h('code', { class: 'id' }, link.message));
	}
	// The keys passed on to the client, under one label of the page's own: a
	// link chooses the names, and could otherwise name a row "Server". A
	// credential is hidden until asked for.
	if (link.extra.length) {
		const pairs = link.extra.slice(0, MAX_EXTRA).map(([key, value]) =>
			h('div', { class: 'extra' }, h('code', {}, `${visible(key, 24)}=`), CREDENTIAL_KEYS.includes(key) ? secretView(key, value) : h('code', {}, visible(value)))
		);
		if (link.extra.length > MAX_EXTRA) pairs.push(h('div', { class: 'url' }, `and ${link.extra.length - MAX_EXTRA} more`));
		row('Also', ...pairs);
	}
	return rows;
}

/** A credential's value, masked like a password field until the viewer reveals it. */
function secretView(/** @type {string} */ key, /** @type {string} */ value) {
	const MASK = '••••••••••••';
	const name = visible(key, 24);
	// Screen readers skip the mask; the button says what it shows.
	const shown = h('code', { class: 'masked', 'aria-hidden': 'true' }, MASK);
	const toggle = h('button', { type: 'button', class: 'link-button', 'aria-label': `Show ${name}` }, 'Show');
	let revealed = false;
	toggle.addEventListener('click', () => {
		revealed = !revealed;
		shown.textContent = revealed ? visible(value) : MASK;
		shown.classList.toggle('masked', !revealed);
		if (revealed) shown.removeAttribute('aria-hidden');
		else shown.setAttribute('aria-hidden', 'true');
		toggle.setAttribute('aria-label', `${revealed ? 'Hide' : 'Show'} ${name}`);
		toggle.textContent = revealed ? 'Hide' : 'Show';
	});
	return h('span', { class: 'secret' }, shown, toggle);
}

/**
 * Copies the link, and when `scannable`, shows its web form as a QR code, to
 * open it on another device such as a phone. A sign-in link is set apart,
 * because it signs in whoever opens it, and never goes out as an `apron:`
 * URI, which any app can claim.
 * @param {Link} link
 * @param {boolean} scannable
 */
function shareView(link, scannable) {
	const signIn = signsIn(link);
	const web = formatLink(link);
	const row = h('div', { class: 'copy' }, copyButton(signIn ? 'Copy sign-in link' : 'Copy link', web), !signIn && copyButton('Copy apron: URI', formatUri(link)));
	const share = h('div', { class: signIn ? 'share sensitive' : 'share' });
	if (signIn) {
		share.append(
			h(
				'p',
				{ class: 'share-warning' },
				svg('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'aria-hidden': 'true' }, svg('circle', { cx: '8', cy: '15', r: '4' }), svg('path', { d: 'M10.8 12.2 19 4m-2 2 2 2m-5 1 2 2' })),
				h('span', {}, h('strong', {}, 'Sign-in link. '), 'Anyone who opens this link can sign in with it, be careful when sharing it.')
			)
		);
	}
	share.append(row);
	if (!scannable || new TextEncoder().encode(web).length > MAX_BYTES) return share;
	const figure = h('figure', { class: 'qr', id: 'qr', hidden: '' });
	const toggle = h('button', { type: 'button', class: 'link-button', 'aria-expanded': 'false', 'aria-controls': 'qr' }, 'Show QR code');
	toggle.addEventListener('click', () => {
		const show = figure.hidden;
		if (show && !figure.firstChild) figure.append(qrImage(web), h('figcaption', {}, 'Scan it with another device to open this link there.'));
		figure.hidden = !show;
		toggle.setAttribute('aria-expanded', String(show));
		toggle.textContent = show ? 'Hide QR code' : 'Show QR code';
	});
	row.append(toggle);
	share.append(figure);
	return share;
}

/**
 * A QR code of `text`, as SVG: dark on light in either theme, because that is
 * what scanners read best, inside the standard's quiet zone of four modules.
 */
function qrImage(/** @type {string} */ text) {
	const { modules } = qrCode(text);
	const size = modules.length + 8;
	let path = '';
	modules.forEach((row, y) => {
		for (let x = 0; x < row.length; x++) {
			if (!row[x]) continue;
			const start = x;
			while (row[x + 1]) x++;
			path += `M${start + 4} ${y + 4}h${x - start + 1}v1h-${x - start + 1}z`;
		}
	});
	return svg(
		'svg',
		{ viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'QR code of this link', 'shape-rendering': 'crispEdges' },
		svg('rect', { width: String(size), height: String(size), fill: '#fff' }),
		svg('path', { d: path, fill: '#000' })
	);
}

function copyButton(/** @type {string} */ label, /** @type {string} */ text) {
	const button = h('button', { type: 'button', class: 'link-button' }, label);
	button.addEventListener('click', async () => {
		try {
			await navigator.clipboard.writeText(text);
			button.textContent = 'Copied';
		} catch {
			button.textContent = "Couldn't copy";
		}
		setTimeout(() => (button.textContent = label), 1600);
	});
	return button;
}

/** @param {'info' | 'warn' | 'danger'} tone */
function notice(tone, /** @type {string} */ text) {
	return h('p', { class: `notice ${tone}`, role: tone === 'info' ? undefined : 'alert' }, text);
}

function invalidView(/** @type {string} */ reason) {
	return h('section', { class: 'card' }, h('h1', {}, "This link doesn't work"), notice('danger', reason), pasteForm());
}

function landingView() {
	const here = (/** @type {import('./registry.js').AppGroup} */ group) => group === 'web' || group === platform;
	// Web apps run in any browser; native ones only on their own platform.
	const rows = h('dl', { class: 'app-table' });
	for (const { group, apps } of appGroups(registry)) {
		const list = h('ul', { class: 'apps' });
		for (const { client, href } of apps) {
			list.append(
				h(
					'li',
					{},
					h('a', { href, rel: 'noopener noreferrer', class: 'app-name' }, client.name),
					client.description && h('span', { class: 'app-description' }, client.description)
				)
			);
		}
		const term = h('dt', {}, GROUP_NAMES[group]);
		if (group === platform) term.append(h('span', { class: 'badge' }, 'This device'));
		rows.append(h('div', { class: here(group) ? 'row here' : 'row' }, term, h('dd', {}, list)));
	}
	return h(
		'div',
		{ class: 'stack' },
		h(
			'section',
			{ class: 'card hero' },
			h('h1', {}, 'Link to your Apron server'),
			h('p', { class: 'lede' }, 'An Apron link opens a server, room or message in whichever Apron app the reader uses.'),
			makerView(),
			h('p', { class: 'muted fine' }, 'Everything after the # stays in the browser: link.apron.chat never receives a link.')
		),
		h(
			'section',
			{ class: 'card' },
			h('h2', {}, 'Apron apps'),
			rows,
			h('p', { class: 'muted' }, 'Making an Apron app? ', h('a', { href: `${REPOSITORY}#adding-a-client` }, 'Add it to this list'), '.')
		),
		h('section', { class: 'card' }, defaultsView()),
		h('section', { class: 'card' }, h('h2', {}, 'Have a link?'), pasteForm('Paste it to see what it opens.'))
	);
}

/**
 * Makes a link to a server from its address, as it is typed. The example
 * link, to the placeholder's server, shows until something is typed.
 */
function makerView() {
	const input = /** @type {HTMLInputElement} */ (
		h('input', {
			type: 'text',
			id: 'server-address',
			inputmode: 'url',
			name: 'server',
			placeholder: EXAMPLE_SERVER,
			autocomplete: 'off',
			autocapitalize: 'off',
			spellcheck: 'false',
			'aria-describedby': 'maker-note'
		})
	);
	const value = h('span', { class: 'made-value' });
	const shown = h('code', { class: 'made-text' }, h('span', { class: 'made-base' }, `${LINK_ORIGIN}/`), h('span', { class: 'made-base' }, '#server='), value);
	const copy = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Copy link', title: 'Copy link' }, copyIcon()));
	// Opens the link here, as a reader would: its page, or straight to a remembered app. Without an href it is off;
	// the role keeps it a link to assistive technology even then.
	const open = h('a', { class: 'icon-button plain', role: 'link', 'aria-label': 'Open link', title: 'Open link' }, openIcon());
	const made = h('div', { class: 'made' }, shown, h('div', { class: 'made-actions' }, copy, open));
	const note = h('p', { class: 'maker-note', id: 'maker-note', 'aria-live': 'polite' });
	const status = h('span', { class: 'visually-hidden', role: 'status' });
	/** @type {string | undefined} */
	let link;
	let resetTimer = 0;
	let noteTimer = 0;
	/** What the note shows, to leave it alone (and unannounced) when nothing changed. */
	let shownNote = '';

	const resetCopy = () => {
		clearTimeout(resetTimer);
		status.textContent = '';
		// Untouched unless it shows a result: leaving the field to click it updates the maker between
		// mousedown and mouseup, and a new icon under the pointer would cancel the click.
		if (copy.getAttribute('aria-label') === 'Copy link') return;
		copy.replaceChildren(copyIcon());
		copy.classList.remove('done');
		copy.setAttribute('aria-label', 'Copy link');
		copy.title = 'Copy link';
	};

	/**
	 * What the maker says about the address: shown once typing pauses, so
	 * the steps on the way to an address (`c`, `ch`, `chat`…) don't flash
	 * notes, or have a screen reader read each one.
	 * @param {boolean} bad
	 * @param {(Node | string)[]} text
	 */
	const say = (bad, text, now = false) => {
		clearTimeout(noteTimer);
		const key = `${bad}:${text.map((part) => (typeof part === 'string' ? part : part.textContent)).join('')}`;
		const show = () => {
			if (key === shownNote) return;
			shownNote = key;
			made.classList.toggle('invalid', bad);
			note.classList.toggle('error', bad);
			note.replaceChildren(...text);
		};
		// Bad news waits for the pause; it goes as soon as the address is fixed.
		if (now || !text.length) show();
		else {
			if (!bad && note.classList.contains('error')) show();
			else noteTimer = window.setTimeout(show, 400);
		}
	};

	const update = (now = false) => {
		resetCopy();
		const text = input.value.trim();
		// Until something is typed, the example is a real server, so its link works like any other.
		// Once typing starts, the link shows what is typed, even before it is an address (`ws`, `https:`).
		const example = !text;
		const parsed = serverLink(example ? EXAMPLE_SERVER : text);
		const block = parsed.kind === 'link' ? blockedEntry(parsed.link, blocked) : undefined;
		// A blocked server gets no link to copy or open (SPEC.md §7).
		link = parsed.kind === 'link' && !block ? formatLink(parsed.link) : undefined;
		made.classList.toggle('example', example);
		if (parsed.kind === 'link') value.textContent = encodeValue(parsed.link.server.value);
		else if (parsed.kind === 'invalid') value.textContent = encodeValue(parsed.detail ?? input.value.trim());
		else value.textContent = encodeValue(text);
		copy.disabled = !link;
		if (link) {
			open.setAttribute('href', `/#${formatParams(/** @type {{ link: Link }} */ (parsed).link)}`);
			open.removeAttribute('aria-disabled');
		} else {
			open.removeAttribute('href');
			open.setAttribute('aria-disabled', 'true');
		}

		if (parsed.kind === 'invalid') {
			const own = MAKER_REASONS[parsed.reason];
			say(true, own ? withCode(own) : [REASONS[parsed.reason]], now);
		} else if (parsed.kind === 'link') {
			const { server } = parsed.link;
			if (block) say(true, [`link.apron.chat has blocked this server: ${block.reason}`], now);
			else if (!server.known) say(false, [`No Apron app listed here supports the ${server.transport} transport yet.`], now);
			else if (server.network === 'loopback') say(false, ['This server is on your own device, so the link works only here.'], now);
			else if (server.network === 'private') say(false, ['This server is on a private network, so the link works only there.'], now);
			else say(false, []);
		} else say(false, []);
	};
	input.addEventListener('input', () => update());
	// Leaving the field says what there is to say at once.
	input.addEventListener('change', () => update(true));
	copy.addEventListener('click', async () => {
		if (!link) return;
		const copying = link;
		let copied = true;
		try {
			await navigator.clipboard.writeText(copying);
		} catch {
			copied = false;
		}
		// The address changed while copying: the result belongs to a link no longer shown.
		if (copying !== link) return;
		resetCopy();
		copy.replaceChildren(copied ? checkIcon() : copyIcon());
		copy.classList.toggle('done', copied);
		copy.setAttribute('aria-label', copied ? 'Copied' : "Couldn't copy");
		copy.title = copied ? 'Copied' : "Couldn't copy";
		// Set on the next frame, after resetCopy emptied it, so a second copy is announced too.
		requestAnimationFrame(() => (status.textContent = copied ? 'Link copied.' : "Couldn't copy the link."));
		resetTimer = window.setTimeout(resetCopy, 1600);
	});
	update(true);
	return h('div', { class: 'maker' }, h('label', { for: 'server-address' }, 'Your server'), input, made, note, status);
}

/**
 * The page's own text, with the parts in backticks as code. Never for text a
 * link or the blocklist chooses.
 * @param {string} text
 */
function withCode(text) {
	return text.split('`').map((part, index) => (index % 2 ? h('code', {}, part) : part));
}

function copyIcon() {
	const attrs = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
	return svg('svg', attrs, svg('rect', { x: '9', y: '9', width: '12', height: '12', rx: '2' }), svg('path', { d: 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1' }));
}

function openIcon() {
	const attrs = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
	return svg('svg', attrs, svg('path', { d: 'M14 4h6v6M20 4l-9 9' }), svg('path', { d: 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5' }));
}

function checkIcon() {
	const attrs = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
	return svg('svg', attrs, svg('path', { d: 'M5 12.5 10 17 19 7' }));
}

/**
 * The web clients links open in, to pick the default and to add or remove
 * the viewer's own. Kept in this browser only.
 */
function defaultsView() {
	const preferred = loadPreferred();
	const list = h('ul', { class: 'choices' });
	for (const client of allClients().clients) {
		if (!client.web) continue;
		const radio = /** @type {HTMLInputElement} */ (h('input', { type: 'radio', name: 'default', value: client.id }));
		radio.checked = client.id === preferred;
		radio.addEventListener('change', () => savePreferred(client.id));
		const item = h('li', {}, h('label', {}, radio, h('span', { class: 'app-name' }, client.name), h('span', { class: 'app-host' }, where(client.web.url))));
		if (client.custom) {
			const remove = h('button', { type: 'button', class: 'link-button' }, 'Remove');
			remove.addEventListener('click', () => {
				storeSaved(loadSaved().filter((app) => `${CUSTOM_PREFIX}${app.url}` !== client.id));
				if (loadPreferred() === client.id) savePreferred(undefined);
				render();
			});
			item.append(remove);
		}
		list.append(item);
	}
	const remember = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', name: 'remember' }));
	remember.checked = loadRemember();
	remember.disabled = !preferred;
	remember.addEventListener('change', () => saveRemember(remember.checked));
	const section = h(
		'section',
		{ class: 'defaults' },
		h('h2', {}, 'Open links with'),
		h('p', { class: 'muted' }, 'Your choice is the first one offered for every link. It stays in this browser.'),
		list,
		h('label', { class: 'remember' }, remember, h('span', {}, 'Open links in my choice without asking. Links to servers on this device or a private network still ask.'))
	);
	// Remembering needs a default to remember.
	list.addEventListener('change', () => (remember.disabled = !loadPreferred()));
	if (selfHostable(registry).length) section.append(webAppForm(render));
	return section;
}

/** Shown for the moment before a remembered choice opens. */
function openingView(/** @type {string} */ name, /** @type {string} */ href) {
	return h(
		'section',
		{ class: 'card' },
		h('h1', {}, `Opening in ${name}…`),
		h('p', { class: 'muted' }, h('a', { href, rel: 'noopener noreferrer' }, new URL(href).host), '. To choose again, turn off "Remember my choice" on ', h('a', { href: '/' }, 'link.apron.chat'), '.')
	);
}

/**
 * Adds a self-hosted web client: its address, saved in this browser, and
 * made the default. Only the viewer adds one; a link never can (SPEC.md §7).
 * @param {() => void} added
 */
function webAppForm(added) {
	const bases = selfHostable(registry);
	const input = /** @type {HTMLInputElement} */ (h('input', { type: 'text', inputmode: 'url', name: 'web-app', placeholder: 'https://chat.example.com/', autocomplete: 'url', spellcheck: 'false', 'aria-label': 'Address of your web app' }));
	const select = bases.length > 1 ? /** @type {HTMLSelectElement} */ (h('select', { 'aria-label': 'Which app it runs' }, ...bases.map((base) => h('option', { value: base.id }, base.name)))) : undefined;
	const error = h('p', { class: 'form-error', 'aria-live': 'polite' });
	const label = bases.length > 1 ? 'Host your own Apron web app? Add its address.' : `Host your own ${bases[0].name}? Add its address.`;
	const form = h('form', { class: 'paste' }, h('label', {}, label), h('div', { class: 'paste-row' }, input, select, h('button', { type: 'submit', class: 'button' }, 'Add')), error);
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		const saved = loadSaved();
		const checked = checkWebAppUrl(input.value, registry, saved);
		if ('problem' in checked) {
			error.textContent = checked.problem;
			return;
		}
		if (!storeSaved([...saved, { url: checked.url, base: select?.value ?? bases[0].id }])) {
			error.textContent = "This browser isn't keeping data for this site (a private window, or site data blocked), so it can't remember the app.";
			return;
		}
		savePreferred(`${CUSTOM_PREFIX}${checked.url}`);
		added();
	});
	return form;
}

function pasteForm(/** @type {string} */ label = 'Have a link? Paste it here.') {
	const input = /** @type {HTMLInputElement} */ (h('input', { type: 'text', name: 'link', placeholder: 'apron:?server=… or https://link.apron.chat/#…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Apron link' }));
	const error = h('p', { class: 'form-error', 'aria-live': 'polite' });
	const form = h('form', { class: 'paste' }, h('label', {}, label), h('div', { class: 'paste-row' }, input, h('button', { type: 'submit', class: 'button primary' }, 'Show')), error);
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		const parsed = parseLink(input.value);
		if (parsed.kind === 'link' && signsIn(parsed.link)) {
			// Shown without passing through the address bar, and out of the field too.
			input.value = '';
			held = parsed.link;
			if (location.search || location.hash) history.replaceState(null, '', '/');
			render();
		} else if (parsed.kind === 'link') location.hash = formatParams(parsed.link);
		else if (parsed.kind === 'invalid') error.textContent = REASONS[parsed.reason];
		else error.textContent = REASONS['not-a-link'];
	});
	return form;
}

window.addEventListener('hashchange', () => {
	// Another link replaces the sign-in link held, if any.
	held = undefined;
	render();
});
render();
