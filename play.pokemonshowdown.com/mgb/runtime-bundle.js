/**
 * MGB runtime data bundle loader (Spike A).
 *
 * Loads one metagame's client data bundle at runtime and merges it into the
 * client's global data tables, then overrides species list, sprite and icon
 * lookup for that metagame. No upstream file is edited: every hook is a
 * wrapper installed from here, after the upstream scripts have loaded.
 *
 * Bundle URL: MGB_PLAY.bundleUrl (production page), else ?mgb=<url> on the page URL.
 * Also: custom moves and, on the production page, a format list reduced to this metagame
 * (decision 0030).
 *
 * Display names (decision 0035): in the client, our species and custom moves are *named* with the
 * creator's display names ("Emberpup"), with aliases so typed or imported names resolve to them.
 * Teams are stored and exported with display names and converted to engine names ("Emberpup-Cnn")
 * only when sent to the server. Equal information (decision 0033): each active creature shows its
 * types and all its possible abilities under its name.
 */
(function () {
	'use strict';

	var params = new URLSearchParams(location.search.replace(/^\?~~[^&]*&?/, '?'));
	/**
	 * A bundle runs as data in our origin's page, so only our own origin's are loaded: same origin, or (local dev,
	 * play.html on :8080 with the web app on :3100) a local page loading from a local host. Otherwise
	 * /play/client.html?mgb=https://elsewhere/... would load anyone's bundle under our name (audit 2026-12-01).
	 */
	var LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;
	function allowedUrl(u) {
		try {
			var url = new URL(u, location.href);
			if (url.origin === location.origin) return url.href;
			if (LOCAL.test(location.hostname) && LOCAL.test(url.hostname) && /^https?:$/.test(url.protocol)) return url.href;
		} catch (e) {}
		console.warn('[MGB] bundle URL not allowed (not this site): ' + u);
		return null;
	}
	var bundleUrl = (window.MGB_PLAY && window.MGB_PLAY.bundleUrl) || params.get('mgb');
	if (bundleUrl) bundleUrl = allowedUrl(bundleUrl);
	if (!bundleUrl) return;
	var bundleFormatId = '';
	/** Tiers (decision 0096): this build's formats, id -> tier name; empty without tiers. */
	var bundleFormats = {};
	var ownFormat = function (id) { return id === bundleFormatId || Object.prototype.hasOwnProperty.call(bundleFormats, id); };
	/**
	 * The format forms start in (decision 0117): the tier asked for (?tier=, the builder's "Test in sandbox"),
	 * else OU when the metagame has it (OU is the main tier), else the first tier.
	 */
	var defaultFormatId = '';

	var custom = {}; // speciesid -> { front, back, icon }
	var engineSpecies = {}; // speciesid -> engine name ("Emberpup-Cnn")
	var engineMoves = {}; // custom move id -> engine name
	var rules = null;
	var formatKey = ''; // format id without the genN prefix, as DexSearch stores it
	/** Every format of this build by that key (decision 0096): null for the main one, else the species its tier allows. */
	var formatKeys = {};
	var itemSuggest = null; // the bundle's item suggestions (decision 0091)

	function genChar(gen) {
		// The teambuilder lists a move only if its learnset entry has the generation digit; for Gen 9
		// outside natdex its legality check also wants the 'a' marker. So Gen 9 entries are '9a'.
		return gen === 9 ? '9a' : String(gen);
	}

	function insertSearchIndex(id, type) {
		var idx = window.BattleSearchIndex;
		if (!idx) return;
		var lo = 0, hi = idx.length;
		while (lo < hi) {
			var mid = (lo + hi) >> 1;
			if (idx[mid][0] < id) lo = mid + 1; else hi = mid;
		}
		if (idx[lo] && idx[lo][0] === id && idx[lo][1] === type) return;
		idx.splice(lo, 0, [id, type]);
		window.BattleSearchIndexOffset.splice(lo, 0, '');
		// alias entries point at their original entry by index
		for (var i = 0; i < idx.length; i++) {
			if (idx[i].length > 2 && typeof idx[i][2] === 'number' && idx[i][2] >= lo && i !== lo) idx[i][2]++;
		}
	}

	// Search by any word of a species' display name (e.g. "charizard" finds "Missing Charizard"), and by
	// the display name itself when it differs from the engine id (renamed species). Alias entries use
	// Showdown's format [alias, type, index of the real entry, highlight offset]; offset 0 = no highlight.
	function insertSearchAliases(id, type, displayName) {
		var idx = window.BattleSearchIndex;
		if (!idx) return;
		var words = String(displayName).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
		for (var k = 0; k < words.length; k++) {
			var alias = words.slice(k).join('');
			if (!alias || id.indexOf(alias) === 0) continue; // the real entry already matches this prefix
			var lo = 0, hi = idx.length;
			while (lo < hi) { var mid = (lo + hi) >> 1; if (idx[mid][0] < alias) lo = mid + 1; else hi = mid; }
			var dup = false;
			for (var j = lo; j < idx.length && idx[j][0] === alias; j++) if (idx[j].length > 2 && idx[idx[j][2]] && idx[idx[j][2]][0] === id) dup = true;
			if (dup) continue;
			idx.splice(lo, 0, [alias, type, -1, 0]);
			window.BattleSearchIndexOffset.splice(lo, 0, '');
			for (var i = 0; i < idx.length; i++) {
				if (i !== lo && idx[i].length > 2 && typeof idx[i][2] === 'number' && idx[i][2] >= lo) idx[i][2]++;
			}
			var t = 0, u = idx.length;
			while (t < u) { var m = (t + u) >> 1; if (idx[m][0] < id) t = m + 1; else u = m; }
			while (t < idx.length && idx[t][0] === id && !(idx[t].length <= 2 && idx[t][1] === type)) t++;
			idx[lo][2] = t;
		}
	}

	// Items (decisions 0045, 0118): the teambuilder offers the frame generation's item list, in this order:
	//  1. Popular in Gen N: the client's own list of what's played most in that generation (Leftovers, Choice Band…);
	//  2. Added to this metagame: items from other generations;
	//  3. the rest of the useful items, grouped by what they're good for (decision 0091);
	//  4. Rarely useful: what the client counts as usually useless or useless (most berries in Gen 3, fossils, balls).
	// Suggestions for the set (by its ability and moves) come above all of these (BattleItemSearch, below).
	// Items removed from the metagame leave the list; items outside it show as illegal, matching the server.
	function applyItems(bundle) {
		var it = bundle.items;
		// The metagame's own items (Mega stones, decision 0076): plain data the client shows and offers.
		Object.keys((it && it.custom) || {}).forEach(function (id) {
			window.BattleItems[id] = Object.assign({}, it.custom[id], { id: id, exists: true });
			for (var mod in Dex.moddedDexes) delete Dex.moddedDexes[mod].cache.Items[id];
			insertSearchIndex(id, 'item');
		});
		var tables = window.BattleTeambuilderTable;
		var table = bundle.gen < 9 ? tables['gen' + bundle.gen] : tables;
		if (!it || !table) return;
		// The client's own list, with its sections, kept as it came: a later bundle (a new version) starts from it again.
		if (!table.mgbItems) table.mgbItems = table.itemSet || (table.items || []).map(function (r) { return typeof r === 'string' ? ['item', r] : [r[0], r[1]]; });
		var section = {}, current = '';
		table.mgbItems.forEach(function (r) { if (r[0] === 'header') current = r[1]; else if (r[0] === 'item') section[r[1]] = current; });
		var removed = {};
		(it.removed || []).forEach(function (id) { removed[id] = true; });
		var added = (it.added || []).filter(function (id) { return !removed[id]; });
		var addedSet = {};
		added.forEach(function (id) { addedSet[id] = true; });
		var items = table.mgbItems.filter(function (r) { return r[0] === 'item' && !removed[r[1]] && !addedSet[r[1]]; }).map(function (r) { return r[1]; });
		var popular = items.filter(function (id) { return /^popular/i.test(section[id] || ''); });
		var rarely = items.filter(function (id) { return /useless|unreleased/i.test(section[id] || ''); });
		var rest = items.filter(function (id) { return popular.indexOf(id) < 0 && rarely.indexOf(id) < 0; });
		var rows = [];
		var block = function (title, ids) { if (ids.length) rows = rows.concat([['header', title]], ids.map(function (id) { return ['item', id]; })); };
		block('Popular in Gen ' + bundle.gen, popular);
		block('Added to this metagame', added);
		// Grouped by what they're good for (decision 0091), in the builder's order, each item under its first group.
		var kinds = it.kinds || {}, labels = it.kindLabels || {};
		if (Object.keys(labels).length) {
			// Most useful first, berries and species-only items last; groups this list doesn't know go after it.
			var order = ["damage", "choice", "bulk", "healing", "survive", "status-cure", "status-orb", "speed", "field", "switching", "accuracy", "trigger", "trapping", "pinch", "berry", "exclusive"];
			var keys = Object.keys(labels).sort(function (x, y) { var i = order.indexOf(x), j = order.indexOf(y); return (i < 0 ? 99 : i) - (j < 0 ? 99 : j); });
			keys.forEach(function (k) { block(labels[k], rest.filter(function (id) { return (kinds[id] || [])[0] === k; })); });
			block('Other items', rest.filter(function (id) { return !(kinds[id] || []).length; }));
		} else block('Items', rest);
		block('Rarely useful', rarely);
		table.itemSet = rows;
		table.items = null;
	}

	// Art URLs go into markup and CSS url(): only http(s), with the characters that could end a CSS
	// url() or an attribute percent-encoded (the compiler only allows our own storage anyway).
	function artUrl(u, base) {
		if (!u) return undefined;
		try { var href = new URL(u, base).href; } catch (e) { return undefined; }
		if (!/^https?:\/\//.test(href)) return undefined;
		return href.replace(/[()'"\\\s]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
	}

	// Type chart and Gen 1-3 physical/special split (decisions 0058, 0063): tooltips, the teambuilder's
	// weakness hints and move categories follow the creator's chart, like the battle does.
	function applyTypes(bundle) {
		if (bundle.specialTypes) {
			var special = {};
			bundle.specialTypes.forEach(function (t) { special[t] = true; });
			Dex.getGen3Category = function (type) { return special[type] ? 'Special' : 'Physical'; };
			for (var m in Dex.moddedDexes) { var moves = Dex.moddedDexes[m].cache.Moves; for (var k in moves) delete moves[k]; }
		}
		if (!bundle.typechart) return;
		var dex = Dex.forGen(bundle.gen);
		Object.keys(bundle.typechart).forEach(function (name) {
			dex.cache.Types[toID(name)] = Object.assign({}, Dex.types.get(name), { name: name, exists: true, damageTaken: bundle.typechart[name] });
		});
		var all = Dex.types.names();
		dex.types.namesCache = all.filter(function (n) { return n in bundle.typechart; });
	}

	function apply(bundle) {
		var base = new URL(bundleUrl, location.href);
		formatKey = bundle.formatId.replace(/^gen\d/, '');
		formatKeys = {};
		formatKeys[formatKey] = null;
		(bundle.formats || []).forEach(function (f) { formatKeys[f.id.replace(/^gen\d/, '')] = f.species || null; });
		var gc = genChar(bundle.gen);
		var tables = window.BattleTeambuilderTable;

		var display = {};
		Object.keys(bundle.species).forEach(function (id) {
			var entry = Object.assign({}, bundle.species[id]);
			var engine = entry.name;
			var shown = entry.displayName || engine;
			entry.name = shown;
			// baseSpecies stays the engine name: the client looks species up by it (a display name
			// would alias back to the same entry and recurse), and the text layer covers where it shows.
			entry.baseSpecies = engine;
			// A Mega form (decision 0076) belongs to its species: the client treats it as that species' Mega.
			if (entry.megaOf && bundle.species[entry.megaOf]) entry.baseSpecies = bundle.species[entry.megaOf].name;
			entry.tier = entry.tier || 'OU';
			delete entry.displayName;
			delete entry.specId;
			delete entry.megaOf;
			window.BattlePokedex[id] = entry;
			for (var mod in Dex.moddedDexes) delete Dex.moddedDexes[mod].cache.Species[id];
			if (toID(shown) !== id) window.BattleAliases[toID(shown)] = engine;
			engineSpecies[id] = engine;
			display[engine] = shown;
			var ls = {};
			(bundle.learnsets[id] || []).forEach(function (m) { ls[m] = gc; });
			tables.learnsets[id] = ls;
			var s = bundle.sprites[id] || {};
			custom[id] = { front: artUrl(s.front, base), back: artUrl(s.back, base), icon: artUrl(s.icon, base), shinyFront: s.shinyFront ? artUrl(s.shinyFront, base) : '', shinyBack: s.shinyBack ? artUrl(s.shinyBack, base) : '' };
			// Mega forms aren't picked in the teambuilder (the species and its stone are), so they aren't searchable.
			if (!bundle.species[id].megaOf) {
				insertSearchIndex(id, 'pokemon');
				insertSearchAliases(id, 'pokemon', shown);
			}
		});
		// Library moves this metagame actually uses (in any learnset); custom moves are keyed separately.
		var usedLibrary = {};
		Object.keys(bundle.learnsets).forEach(function (sid) {
			bundle.learnsets[sid].forEach(function (m) { if (!(bundle.moves || {})[m]) usedLibrary[m] = true; });
		});
		Object.keys(bundle.moves || {}).forEach(function (id) {
			var mv = bundle.moves[id];
			var engine = mv.name;
			var shown = mv.displayName || engine;
			var entry = Object.assign({}, mv, { id: id, name: shown });
			delete entry.displayName;
			window.BattleMovedex[id] = entry;
			for (var mod in Dex.moddedDexes) delete Dex.moddedDexes[mod].cache.Moves[id];
			// A custom move's name means the custom move on this page, even when an official move has the
			// same name (e.g. a custom "Bullet Punch" in Gen 3, where the official one is Gen 4). The
			// compiler refuses the ambiguous case: a custom name equal to an official move the metagame uses.
			if (toID(shown) !== id && !usedLibrary[toID(shown)]) {
				window.BattleAliases[toID(shown)] = engine;
				for (var mod2 in Dex.moddedDexes) delete Dex.moddedDexes[mod2].cache.Moves[toID(shown)];
			}
			// The battle animation it plays (decision 0104): another move's entry, shared, never code from the bundle.
			// data/graphics.js (the animation tables) loads before this file; without it, upstream falls back to Tackle.
			delete entry.animation;
			var anims = window.BattleMoveAnims;
			if (anims && mv.animation && Object.prototype.hasOwnProperty.call(anims, mv.animation) && !Object.prototype.hasOwnProperty.call(anims, id)) anims[id] = anims[mv.animation];
			engineMoves[id] = engine;
			display[engine] = shown;
			insertSearchIndex(id, 'move');
		});
		// Moves the creator adjusted (decision 0058): the numbers players see match the battle.
		Object.keys(bundle.moveAdjustments || {}).forEach(function (id) {
			if (window.BattleMovedex[id]) Object.assign(window.BattleMovedex[id], bundle.moveAdjustments[id]);
			var tables = window.BattleTeambuilderTable || {};
			for (var key in tables) {
				var moveData = tables[key] && tables[key].overrideMoveData;
				if (moveData && moveData[id]) Object.assign(moveData[id], bundle.moveAdjustments[id]);
			}
			for (var mod3 in Dex.moddedDexes) delete Dex.moddedDexes[mod3].cache.Moves[id];
		});
		// Later moves as they are in this generation (a retype, Gen 1-3's category by type): not "changed moves",
		// just what the battle uses, so tooltips and the move buttons match it.
		Object.keys(bundle.moveLooks || {}).forEach(function (id) {
			if (window.BattleMovedex[id]) Object.assign(window.BattleMovedex[id], bundle.moveLooks[id]);
			var tables = window.BattleTeambuilderTable || {};
			for (var key in tables) {
				var moveData = tables[key] && tables[key].overrideMoveData;
				if (moveData && moveData[id]) Object.assign(moveData[id], bundle.moveLooks[id]);
			}
			for (var mod4 in Dex.moddedDexes) delete Dex.moddedDexes[mod4].cache.Moves[id];
		});
		applyTypes(bundle);
		applyItems(bundle);
		rules = bundle.rules || { teamSize: { min: 1, max: 6 }, level: 100, speciesClause: true };
		// Moves the frame generation dropped ("Past", e.g. Pursuit in Gen 9) exist in this metagame when
		// the creator gave them to a species (the compiler enables them on the server); show them too.
		Object.keys(bundle.learnsets).forEach(function (sid) {
			bundle.learnsets[sid].forEach(function (m) {
				var entry = window.BattleMovedex[m];
				if (entry && entry.isNonstandard === 'Past') {
					entry.isNonstandard = null;
					for (var mod in Dex.moddedDexes) delete Dex.moddedDexes[mod].cache.Moves[m];
				}
			});
		});
		if (window.MGB_TEXT) {
			window.MGB_TEXT.setTitle(bundle.title);
			window.MGB_TEXT.add(display);
		}
		var newsTitle = document.getElementById('mgb-news-title');
		if (newsTitle) newsTitle.textContent = bundle.title;
		showHouseRules(bundle);
		bundleFormatId = bundle.formatId;
		bundleFormats = {};
		(bundle.formats || []).forEach(function (f) { bundleFormats[f.id] = f.tier; });
		var asked = window.MGB_PLAY && window.MGB_PLAY.tier;
		var ou = Object.keys(bundleFormats).filter(function (id) { return toID(bundleFormats[id]) === 'ou'; })[0];
		// The first tier's format has no suffix, so a tier not found by suffix is the first one.
		defaultFormatId = asked ? (ownFormat(bundleFormatId + 't' + asked) ? bundleFormatId + 't' + asked : bundleFormatId) : (ou || bundleFormatId);
		window.MGB_DEFAULT_FORMAT = defaultFormatId;
		migrateTeams();
		// The team list may already have been drawn (e.g. the page opened on #teambuilder) before this
		// bundle arrived; its cached icons are blanks for our species, so redraw them now.
		if (window.PS && PS.teams) PS.teams.list.forEach(function (team) { team.iconCache = null; });
		refilterFormats();
		if (window.PS) {
			PS.update();
			for (var rid in PS.rooms) if (rid === 'teambuilder' || rid.indexOf('team-') === 0) PS.rooms[rid].update(null);
		}

		var rows = [['header', bundle.title]].concat(Object.keys(bundle.species).filter(function (id) {
			return !bundle.species[id].megaOf;
		}).map(function (id) {
			return ['pokemon', id];
		}));
		var origBase = BattlePokemonSearch.prototype.getBaseResults;
		BattlePokemonSearch.prototype.getBaseResults = function () {
			if (!Object.prototype.hasOwnProperty.call(formatKeys, this.format)) return origBase.apply(this, arguments);
			// A tier's format offers only the species that tier allows (decision 0096).
			var allowed = formatKeys[this.format];
			var tierRows = allowed ? rows.filter(function (r) { return r[0] !== 'pokemon' || allowed.indexOf(r[1]) >= 0; }) : rows;
			if (!rules.speciesClause || !editor) return tierRows.slice();
			// Species Clause: species already on the team (other slots) are not offered again.
			var current = this.set;
			var taken = {};
			(editor.sets || []).forEach(function (set) { if (set && set !== current && set.species) taken[Dex.species.get(set.species).id] = true; });
			return tierRows.filter(function (r) { return r[0] !== 'pokemon' || !taken[r[1]]; });
		};
		// Searching by name also lists the engine's own species that aren't in the metagame, under "Illegal" (an official
		// Charizard next to the metagame's): leave those out. The metagame's own species outside this tier still show.
		var origText = DexSearch.prototype.textSearch;
		DexSearch.prototype.textSearch = function () {
			var out = origText.apply(this, arguments);
			var ts = this.typedSearch;
			if (!ts || ts.searchType !== 'pokemon' || !Object.prototype.hasOwnProperty.call(formatKeys, ts.format)) return out;
			out = out.filter(function (r) { return r[0] !== 'pokemon' || !!bundle.species[r[1]]; });
			// A header left with nothing under it goes too.
			return out.filter(function (r, i) { return r[0] !== 'header' || (out[i + 1] && out[i + 1][0] !== 'header'); });
		};

		// Items to suggest for the set (decision 0091): by its ability and moves (Guts: Flame Orb; Drought: Heat Rock;
		// Shell Smash: White Herb), first, when the metagame offers them.
		// Installed once; a later bundle only replaces the data, so headers never stack.
		itemSuggest = bundle.items && bundle.items.suggest;
		if (BattleItemSearch.prototype.mgbSuggests) return console.log('[MGB] bundle applied: ' + bundle.formatId);
		BattleItemSearch.prototype.mgbSuggests = true;
		var origItems = BattleItemSearch.prototype.getBaseResults;
		BattleItemSearch.prototype.getBaseResults = function () {
			var base = origItems.apply(this, arguments);
			var suggest = itemSuggest;
			if (!Object.prototype.hasOwnProperty.call(formatKeys, this.format) || !suggest || !this.set) return base;
			var offered = {};
			base.forEach(function (r) { if (r[0] === 'item') offered[r[1]] = true; });
			var reasons = [];
			var ability = toID(this.set.ability);
			if (ability && suggest.abilities[ability]) reasons.push([Dex.abilities.get(ability).name, suggest.abilities[ability]]);
			(this.set.moves || []).forEach(function (m) { var id = toID(m); if (suggest.moves[id]) reasons.push([Dex.moves.get(id).name, suggest.moves[id]]); });
			var picked = {}, rows = [], why = [];
			reasons.forEach(function (x) {
				x[1].forEach(function (id) {
					if (!offered[id] || picked[id]) return;
					picked[id] = true; rows.push(['item', id]);
					if (why.indexOf(x[0]) < 0) why.push(x[0]);
				});
			});
			if (!rows.length) return base;
			return [['header', 'Suggested for ' + why.join(', ')]].concat(rows, base.filter(function (r) { return !(r[0] === 'item' && picked[r[1]]); }));
		};

		console.log('[MGB] bundle applied: ' + bundle.formatId + ', ' + Object.keys(bundle.species).length + ' species');
	}

	// Status rules (decision 0042) are shown to players: changed mechanics must never be a surprise.
	window.MGB_HOUSE_RULES = function () { if (window.MGB_BUNDLE) showHouseRules(window.MGB_BUNDLE); };
	function showHouseRules(bundle) {
		var c = (bundle.mechanics && bundle.mechanics.conditions) || {};
		var names = { par: 'Paralysis', brn: 'Burn', slp: 'Sleep', frz: 'Freeze', psn: 'Poison', tox: 'Bad poison', confusion: 'Confusion', flinch: 'Flinch' };
		var lines = [];
		Object.keys(c).forEach(function (id) {
			var r = c[id];
			if (r.enabled === false) { lines.push(names[id] + ' is turned off.'); return; }
			if (id === 'par' && r.fullParalysis === false) lines.push('Paralysis never fully paralyses.');
			if (id === 'par' && r.speedDrop === false) lines.push('Paralysis doesn\'t lower Speed.');
			if (id === 'brn' && r.residual === false) lines.push('Burn deals no damage at the end of the turn.');
		});
		var m = bundle.mechanics || {};
		if (m.criticalHits === false) lines.push('Critical hits are turned off.');
		(m.addedTypes || []).forEach(function (t) {
			lines.push('The ' + t.type + ' type is added' + (bundle.gen <= 3 ? ', and its moves are ' + t.category.toLowerCase() + '.' : '.'));
		});
		(m.removedTypes || []).forEach(function (t) { lines.push('The ' + t + " type isn't in this metagame: no creature has it, and its moves are out."); });
		var mult = function (x) { return x === 0.5 ? '½×' : x + '×'; };
		var tm = m.typeMatchups || [];
		if (tm.length && tm.length <= 6) lines.push('Type matchups: ' + tm.map(function (x) { return x.attacker + ' → ' + x.defender + ' ' + mult(x.multiplier); }).join(', ') + '.');
		else if (tm.length) lines.push(tm.length + ' type matchups are changed. Move tooltips show the real effectiveness.');
		Object.keys(m.typeCategories || {}).forEach(function (t) { lines.push(t + ' moves are ' + m.typeCategories[t].toLowerCase() + '.'); });
		var immNames = { brn: 'burn', par: 'paralysis', psn: 'poison', frz: 'freeze', sandstorm: 'sandstorm damage', hail: 'hail damage', powder: 'powder moves', prankster: 'Prankster status moves', trapped: 'being trapped' };
		(m.typeImmunities || []).forEach(function (x) { lines.push(x.type + (x.immune ? ' is immune to ' : ' is not immune to ') + (immNames[x.effect] || x.effect) + '.'); });
		var edited = Object.keys(bundle.moveAdjustments || {}).map(function (id) { return Dex.moves.get(id).name; }).sort();
		if (edited.length) lines.push('Changed moves: ' + edited.join(', ') + '.');
		var news = document.querySelector('#room-news .newsentry');
		if (!lines.length || !news || news.querySelector('.mgb-house-rules')) return;
		var box = document.createElement('div');
		box.className = 'mgb-house-rules';
		box.innerHTML = '<p><strong>House rules</strong></p><ul>' + lines.map(function (l) { return '<li>' + BattleLog.escapeHTML(l) + '</li>'; }).join('') + '</ul>';
		news.appendChild(box);
	}

	function speciesId(pokemon) {
		if (!pokemon) return '';
		var name;
		if (typeof pokemon === 'string') name = pokemon;
		else if (pokemon.volatiles && pokemon.volatiles.formechange && !pokemon.volatiles.transform) name = pokemon.volatiles.formechange[1];
		else name = pokemon.speciesForme || pokemon.species || pokemon.name;
		return Dex.species.get(name).id || toID(name); // display names resolve through aliases
	}

	var origSprite = Dex.getSpriteData;
	Dex.getSpriteData = function (pokemon, isFront, options) {
		var c = custom[speciesId(pokemon)];
		if (!c) return origSprite.apply(this, arguments);
		// Same rule as upstream's getSpriteData: a transformed Pokemon shows the target's shininess.
		var isShiny = pokemon && pokemon.volatiles ? (pokemon.volatiles.transform ? pokemon.volatiles.transform[2] : pokemon.shiny) : options && options.shiny;
		var useShiny = isShiny && c.shinyFront;
		return {
			gen: (options && options.gen) || 6,
			w: 96, h: 96, y: 0,
			url: isFront ? (useShiny ? c.shinyFront : c.front) : (useShiny ? (c.shinyBack || c.shinyFront) : (c.back || c.front)),
			pixelated: false,
			isFrontSprite: !!isFront,
			cryurl: '',
			shiny: false,
		};
	};

	var origTbSprite = Dex.getTeambuilderSprite;
	Dex.getTeambuilderSprite = function (pokemon) {
		var c = pokemon && custom[speciesId(pokemon.species || pokemon)];
		if (!c) return origTbSprite.apply(this, arguments);
		// Where the client puts its own 96px sprites (10px 5px in the set's box), not centred: the box is the whole
		// set row (Details, Moves, Stats), so a centred sprite ended up behind the Details column.
		return 'background-image:url(' + (pokemon.shiny && c.shinyFront ? c.shinyFront : c.front) + ');background-position:10px 5px;background-size:96px 96px;background-repeat:no-repeat';
	};

	var origIcon = Dex.getPokemonIcon;
	Dex.getPokemonIcon = function (pokemon) {
		var c = custom[speciesId(pokemon)];
		if (!c || !c.icon) return origIcon.apply(this, arguments);
		// Fainted creatures are greyed out and crossed, on both sides (team icons, switch buttons).
		var fainted = pokemon && typeof pokemon === 'object' && pokemon.fainted;
		return fainted
			? 'background:linear-gradient(to top right,transparent 46%,#c00 46%,#c00 54%,transparent 54%),url(' + c.icon + ') no-repeat center;background-size:contain;opacity:.55;filter:grayscale(100%)'
			: 'background:transparent url(' + c.icon + ') no-repeat center;background-size:contain';
	};

	// Production page: the menus only offer this metagame's format.
	var lastFormats = null;
	function filterFormats(list) {
		var keep = [list[0], ',1', 'Metagame Builder'];
		for (var i = 1; i < list.length; i++) {
			var e = list[i];
			if (!e || e.charAt(0) === ',') continue;
			var name = e.lastIndexOf(',') >= 0 ? e.slice(0, e.lastIndexOf(',')) : e;
			if (ownFormat(toID(name))) {
				// The sandbox's formats are hidden from searching on the server (others mustn't see them); here, in the
				// owner's own sandbox, they're what the Battle the bot menu picks from (decision 0117).
				var code = parseInt(e.slice(e.lastIndexOf(',') + 1), 16);
				if (window.MGB_PLAY && window.MGB_PLAY.sandbox && !isNaN(code)) e = name + ',' + (code | 2).toString(16);
				keep.push(e);
				if (window.MGB_TEXT) window.MGB_TEXT.add(makeMap(name));
			}
		}
		return keep;
	}
	function makeMap(name) {
		// The menus show the name with and without the "[Gen N] " prefix; with tiers, "Realmons OU".
		var id = toID(name), tier = bundleFormats[id];
		var m = {}, title = (window.MGB_BUNDLE_TITLE || name) + (tier ? ' ' + tier : '');
		m[name] = title;
		m[name.replace(/^\[Gen \d\] /, '')] = title;
		m[id.replace(/^gen\d/, '')] = title; // team folders show the raw id
		m[id] = title; // the open folder's heading shows the whole id ("gen3Edge Lab" otherwise)
		return m;
	}
	// The format list can arrive before this script runs, so filter what was already parsed too.
	function refilterFormats() {
		if (!window.MGB_PLAY || !bundleFormatId) return;
		if (lastFormats && window.PS && PS.mainmenu) {
			PS.mainmenu.parseFormats(lastFormats);
		} else if (window.BattleFormats) {
			for (var id in BattleFormats) if (!ownFormat(id)) delete BattleFormats[id];
			for (var own in BattleFormats) {
				if (window.MGB_TEXT) window.MGB_TEXT.add(makeMap(BattleFormats[own].name));
				// The owner's own sandbox: its tiers are what Battle the bot picks from (decision 0117), as in filterFormats.
				if (window.MGB_PLAY.sandbox) BattleFormats[own].searchShow = true;
			}
		}
		if (window.PS && PS.mainmenu) PS.mainmenu.update(null);
	}
	if (window.MGB_PLAY && window.MainMenuRoom) {
		var origParse = MainMenuRoom.prototype.parseFormats;
		MainMenuRoom.prototype.parseFormats = function (list) {
			if (list !== lastFormats) lastFormats = list;
			return origParse.call(this, bundleFormatId ? filterFormats(list) : list);
		};
	}

	// Forms default to this metagame's format (its OU, decision 0117) instead of upstream's random battle.
	if (window.MGB_PLAY && window.TeamForm) {
		var origRender = TeamForm.prototype.render;
		TeamForm.prototype.render = function () {
			// Before upstream's render picks its random-battle default (empty format), or after it did.
			if (bundleFormatId && !this.props.format && (!this.format ||
				(window.BattleFormats && !BattleFormats[toID(this.format.split('@@@')[0])]))) this.format = defaultFormatId || bundleFormatId;
			return origRender.apply(this, arguments);
		};
	}

	// A team made for an older version (or the sandbox) of this metagame follows it to the version
	// shown on this page; otherwise it would be validated against the old rules (e.g. a move the
	// creator added later would be "illegal").
	function migrateTeams() {
		if (!window.MGB_PLAY || !window.PS || !PS.teams) return;
		var m = /^(gen\dmgb[0-9a-f]{12})(v\d+|sandbox)$/.exec(bundleFormatId);
		if (!m) return;
		var moved = 0;
		PS.teams.list.forEach(function (team) {
			// A team keeps its tier (decision 0096) when this version still has it; otherwise it goes to the main format.
			var f = /^(gen\dmgb[0-9a-f]{12})(v\d+|sandbox)(t[a-z0-9]{1,12})?$/.exec(team.format || '');
			if (!f || f[1] !== m[1]) return;
			var to = f[3] && ownFormat(bundleFormatId + f[3]) ? bundleFormatId + f[3] : bundleFormatId;
			if (team.format !== to) { team.format = to; moved++; }
		});
		if (moved) {
			PS.teams.save();
			console.log('[MGB] moved ' + moved + ' team(s) to ' + bundleFormatId);
		}
	}

	// Teams go to the server with engine names; nicknames default to the display name (decision 0035).
	function toEngineTeam(packed) {
		if (!packed || !window.Teams) return packed;
		var sets = Teams.unpack(packed);
		if (!sets) return packed;
		sets.forEach(function (set) {
			var sid = Dex.species.get(set.species).id;
			if (engineSpecies[sid]) {
				var shown = set.species;
				set.species = engineSpecies[sid];
				if (!set.name && shown.length <= 18) set.name = shown;
			}
			set.moves = (set.moves || []).map(function (m) {
				var mid = Dex.moves.get(m).id;
				return engineMoves[mid] || m;
			});
		});
		return Teams.pack(sets);
	}
	window.MGB_ENGINE_TEAM = toEngineTeam; // the sandbox bot sends teams on its own connection
	if (window.PS && PS.send) {
		var origSend = PS.send;
		PS.send = function (msg) {
			if (typeof msg === 'string' && msg.indexOf('/utm ') === 0) {
				arguments[0] = '/utm ' + toEngineTeam(msg.slice(5));
			}
			return origSend.apply(this, arguments);
		};
	}

	// The team editor currently open (for the Species Clause filter above).
	var editor = null;
	if (window.TeamEditorState) {
		var origUpdateTeam = TeamEditorState.prototype.updateTeam;
		TeamEditorState.prototype.updateTeam = function () {
			editor = this;
			return origUpdateTeam.apply(this, arguments);
		};
	}

	// Equal information (decision 0033): types and every possible ability under each active creature.
	if (window.PokemonSprite) {
		var origStatbar = PokemonSprite.prototype.getStatbarHTML;
		PokemonSprite.prototype.getStatbarHTML = function (pokemon) {
			var html = origStatbar.apply(this, arguments);
			try {
				var species = Dex.species.get(pokemon.speciesForme);
				if (!species.exists) return html;
				var types = pokemon.getTypeList ? pokemon.getTypeList() : species.types;
				var abilities = [];
				// Gen 1-2 species have "No Ability": nothing to show.
				for (var k in species.abilities) if (species.abilities[k] && species.abilities[k] !== 'No Ability' && abilities.indexOf(species.abilities[k]) < 0) abilities.push(species.abilities[k]);
				var tags = '<div class="mgb-info">' + types.map(function (t) {
					return '<img src="' + Dex.resourcePrefix + 'sprites/types/' + encodeURIComponent(t) + '.png" alt="' + BattleLog.escapeHTML(t) + '" width="32" height="14" />';
				}).join('') + (abilities.length ? ' <span>' + abilities.map(BattleLog.escapeHTML).join(' / ') + '</span>' : '') + '</div>';
				// Upstream leaves the statbar's own div open; the tags go after the HP bar inside it.
				return html + tags;
			} catch (e) {
				return html;
			}
		};
	}

	// New teams start in this metagame's format.
	if (window.MGB_PLAY && window.TeambuilderRoom) {
		var origCreate = TeambuilderRoom.prototype.createTeam;
		TeambuilderRoom.prototype.createTeam = function (copyFrom) {
			var team = origCreate.apply(this, arguments);
			if (!copyFrom && bundleFormatId) team.format = defaultFormatId || bundleFormatId;
			return team;
		};
	}

	// Version watch (published pages only): never keep players on an older version. A team made
	// there would be checked against the old rules (e.g. a move added in the new version "does not
	// exist"). While a newer version loads on the battle server, say so; once it is live, switch
	// (reload, which also moves teams over) unless a battle is in progress.
	var banner = null;
	function showBanner(html) {
		if (!banner) {
			banner = document.createElement('div');
			banner.style.cssText = 'position:fixed;top:6px;left:50%;transform:translateX(-50%);z-index:10000;background:#1e3a8a;color:#fff;' +
				'padding:6px 12px;border-radius:6px;font:13px/1.4 sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);max-width:90%';
			document.body.appendChild(banner);
		}
		banner.innerHTML = html;
	}
	function inBattle() {
		return window.PS && Object.keys(PS.rooms).some(function (id) {
			var room = PS.rooms[id];
			return id.indexOf('battle-') === 0 && room.battle && !room.battle.ended && room.side;
		});
	}
	function watchVersions(bundle) {
		if (!window.MGB_PLAY || MGB_PLAY.sandbox || !MGB_PLAY.slug) return;
		var current = bundle.version;
		var check = function () {
			fetch('/api/play/' + MGB_PLAY.slug + '/status', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (st) {
				if (!st) return schedule(60000);
				if (st.live && st.live > current) {
					if (inBattle()) {
						showBanner(BattleLog.escapeHTML(bundle.title) + ' was updated to version ' + st.live + '. <button class="button" onclick="location.reload()">Reload</button> after your battle to use it.');
						return schedule(30000);
					}
					// Guard against a reload loop if the page keeps getting the old version.
					var key = 'mgb-switch-' + MGB_PLAY.slug + '-' + st.live, tries = 0;
					try { tries = Number(sessionStorage.getItem(key) || 0); sessionStorage.setItem(key, String(tries + 1)); } catch (e) {}
					if (tries >= 2) {
						showBanner('Version ' + st.live + ' is out. <button class="button" onclick="location.reload()">Reload</button> to use it.');
						return schedule(60000);
					}
					showBanner('Switching to version ' + st.live + ' of ' + BattleLog.escapeHTML(bundle.title) + '…');
					setTimeout(function () { location.reload(); }, 1200);
					return;
				}
				if (st.loading && st.latest > current) {
					showBanner('Version ' + st.latest + ' of ' + BattleLog.escapeHTML(bundle.title) + ' is loading on the battle server. This page switches to it automatically; wait a moment before making teams.');
					return schedule(3000);
				}
				if (st.error && st.latest > current) {
					showBanner('Version ' + st.latest + ' could not be loaded on the battle server. You are playing version ' + current + '.');
				}
				schedule(60000);
			}).catch(function () { schedule(60000); });
		};
		var schedule = function (ms) { setTimeout(check, ms); };
		check();
	}

	window.MGB_READY = fetch(bundleUrl).then(function (r) {
		if (!r.ok) throw new Error('bundle HTTP ' + r.status);
		return r.json();
	}).then(function (b) { window.MGB_BUNDLE_TITLE = b.title; window.MGB_BUNDLE = b; return b; }).then(function (b) {
		apply(b);
		watchVersions(b);
		return b;
	}).catch(function (e) {
		console.error('[MGB] bundle failed to load', e);
	});
})();

/**
 * On a phone (the client's narrow mode), open on the room, not on the room list (mobile check, 2026-11-17).
 * Upstream starts scrolled to the 280px list, where we have only Home and Chat Rooms; the room with Battle! sat half
 * off-screen. ☰ still brings the list back. Once, at load.
 */
(function () {
	'use strict';
	window.addEventListener('load', function () {
		setTimeout(function () {
			var V = window.PSView;
			if (V && V.narrowMode && V.getScrollX() < 1) V.scrollToRoom();
		}, 0);
	});
})();
