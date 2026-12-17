"""Draw EXP 026's six charts from its public records, and pin them.

  python3 scripts/planted-fault-replay-charts.py            draw the six PNGs and write their manifest
  python3 scripts/planted-fault-replay-charts.py --check    draw them in a temporary folder; exit 1 unless every PNG
                                                            and the manifest are the committed bytes

Reads only site/data/planted-fault-replay/results.json and preregistration.json. Writes
site/assets/planted-fault-replay/{detection,h2,h3,safety,appendix,spend}.png and
experiments/planted-fault-replay/charts.json: the sha256 of this script and of both inputs, the library versions, and
for each PNG its sha256 and size, plus what the figure shows, read back from the drawn artists after drawing: every
visible string with its panel (items) and the length of every bar and value of every heat-map cell with the category
label at its position (marks). Each panel is named by an axes id set when it is drawn.

Needs matplotlib and numpy (the pinned PNGs were drawn with matplotlib 3.10.3 and numpy 2.5.5; another version can
draw different bytes). CI has neither, so CI does not redraw and does not read pixels:
scripts/planted-fault-replay-charts.test.mjs checks the manifest against the PNG bytes, the inputs and this script,
rebuilds from the records every string each panel must show and every bar and cell value, and compares them exactly.
"""
import hashlib
import json
import os
import sys
import tempfile
import textwrap
from fractions import Fraction
import re

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from matplotlib.colors import ListedColormap  # noqa: E402
from matplotlib.patches import Patch  # noqa: E402

RESULTS = 'site/data/planted-fault-replay/results.json'
PREREG = 'site/data/planted-fault-replay/preregistration.json'
ASSETS = 'site/assets/planted-fault-replay'
MANIFEST = 'experiments/planted-fault-replay/charts.json'
SCRIPT = 'scripts/planted-fault-replay-charts.py'
CHARTS = ('detection.png', 'h2.png', 'h3.png', 'safety.png', 'appendix.png', 'spend.png')

H2_STAGES = ('S1', 'S2-adj', 'S3')
FINDER_VIEWS = ('S1', 'S2-raw', 'S2-adj', 'S3')
RULES = ('leadBased', 'harmonised')
TREATMENTS = ('as-real', 'excluded')
INK, INK2, MUTED, GRID, AXIS, SURFACE = '#0b0b0b', '#52514e', '#898781', '#e1e0d9', '#c3c2b7', '#fcfcfb'
SERIES = ('#2a78d6', '#eb6834', '#1baf7a', '#eda100')
SEQ = ('#cde2fb', '#9ec5f4', '#6da7ec', '#3987e5', '#256abf', '#184f95')
STATUS = {'good': '#0ca30c', 'warning': '#fab219', 'serious': '#ec835a', 'critical': '#d03b3b'}
VERDICT_STATUS = {'SUPPORTED': 'good', 'PARTIAL': 'warning', 'REFUTED': 'critical'}
WINDOW = ('window: 758 stage calls 2026-12-14T23:50Z to 2026-12-15T23:23Z and 1,658 rater batches '
          '2026-12-15T23:24Z to 2026-12-16T08:58Z | engines named by role')
FOOT = ('source: EXP 026 results.json, its results block (the --score output of 2026-12-16T08:59Z at drop level D3, '
        'preregistration v9, amendment 13, in its public edition) | ' + WINDOW)
FOOT_SPEND = ('source: EXP 026 results.json, its spend block (the run and rate passes\' own summaries, not the scorer) and '
              'postReviewAdditions.capReconciliation (added 2026-12-17) | ' + WINDOW)
SIDE_NOTE = ('Not in the --score output:\nper-engine S2 rates,\nthe leave-own-finds-out\ntable and the H3 recall\n'
             'counts. The last two are\nin results.json\npostReviewAdditions.')


def sha256(path):
    with open(path, 'rb') as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def pub(x):
    """The public entry ids of a list of entry ids, or of the public edition's {publicEntries, privateRepositoryEntries}."""
    return x if isinstance(x, list) else x['publicEntries']


def count(x):
    """A list of entry ids, or the public edition's {publicEntries, privateRepositoryEntries}: how many entries."""
    if isinstance(x, list):
        return len(x)
    return len(x['publicEntries']) + x['privateRepositoryEntries']


def num(pattern, text):
    m = re.search(pattern, text)
    if not m:
        raise SystemExit('preregistration: no match for %r' % pattern)
    return [Fraction(g) for g in m.groups()]


def plan_facts(P):
    """The thresholds the charts print, parsed out of the public plan's decision-rule sentences (fail closed)."""
    H2, H3 = P['decisionRules']['H2'], P['decisionRules']['H3']
    p2, p3 = H2['predicates'], H3['predicates']
    ly_e, ly_c = num(r'U has < (\d+) entries or spans < (\d+) clusters', p2['LY'])
    (dom,) = num(r'misses \(U minus the catches of s\) at most (\d+) union entries', p2['DOM'])
    sup_e, sup_c = num(r'has >= (\d+) entries spanning >= (\d+) clusters', p2['SUP'])
    (mc_items,) = num(r'fewer than (\d+) resolved PAIRED raw items', p3['MC'])
    mc_comp, mc_m = num(r'fewer than (\d+) components with m_k >= (\d+)', p3['MC'])
    (ne_e,) = num(r'E < (\d+)', p3['NE'])
    prec_g, prec_pct = num(r'G >= ([\d.]+) AND gain > 0 in at least (\d+)% of the ELIGIBLE components', p3['PREC'])
    null_raw, null_g1, null_g2, null_pct = num(
        r'\(precision_raw >= ([\d.]+) AND G < ([\d.]+)\) OR \(G < ([\d.]+) AND gain <= 0 in at least (\d+)% of the ELIGIBLE',
        p3['NULL'])
    (rec_d,) = num(r'recall_adj >= recall_raw - (\d+(?:\.\d+)?)', p3['REC'])
    (guard_n,) = num(r'The guard set is the (\d+) primary entries', H2['ascertainmentGuard'])
    guard = re.findall(r'\b(rnd\d+-[a-z0-9-]+[a-z0-9])\b', H2['ascertainmentGuard'].split('. GM:')[0])
    eff = next(e for e in P['effectiveN'] if e['set'] == 'H2 primary set')
    return {
        'h2': {'lyEntries': ly_e, 'lyClusters': ly_c, 'domMaxMisses': dom, 'supRestEntries': sup_e,
               'supRestClusters': sup_c, 'guard': guard, 'guardN': int(guard_n)},
        'h3': {'mcItems': mc_items, 'mcComponents': mc_comp, 'mcM': mc_m, 'neE': ne_e, 'precG': prec_g,
               'precPct': prec_pct, 'nullRaw': null_raw, 'nullG': null_g1, 'nullG2': null_g2, 'nullPct': null_pct,
               'recDrop': rec_d},
        'effectiveN': {'h2Entries': int(eff['units'].split()[0]), 'h2Clusters': eff['clusters']},
    }


def yn(b):
    if b is True:
        return 'yes'
    if b is False:
        return 'no'
    raise SystemExit('predicate is not a bool: %r' % (b,))


def yn3(b):
    return 'n/c' if b is None else yn(b)


def style():
    plt.rcParams.update({'font.family': 'sans-serif', 'font.size': 10, 'axes.edgecolor': AXIS, 'axes.labelcolor': INK2,
                         'xtick.color': MUTED, 'ytick.color': MUTED, 'axes.titlecolor': INK, 'figure.facecolor': SURFACE,
                         'axes.facecolor': SURFACE, 'savefig.facecolor': SURFACE, 'axes.spines.top': False,
                         'axes.spines.right': False, 'text.color': INK})


def badge(fig, x, y, text, size=12):
    st = VERDICT_STATUS.get(text)
    color = STATUS[st] if st else MUTED
    icon = {'good': '✓ ', 'warning': '◐ ', 'critical': '✗ '}.get(st, '– ')
    fig.text(x, y, icon + text, fontsize=size, fontweight='bold', color='#ffffff' if st != 'warning' else INK,
             bbox=dict(boxstyle='round,pad=0.35', fc=color, ec='none'), ha='left', va='center')


def table(ax, cells, col_labels, col_widths=None, fontsize=9, highlight=None):
    ax.axis('off')
    t = ax.table(cellText=cells, colLabels=col_labels, loc='upper left', cellLoc='left', colLoc='left',
                 colWidths=col_widths)
    t.auto_set_font_size(False)
    t.set_fontsize(fontsize)
    for (r, c), cell in t.get_celld().items():
        cell.set_edgecolor(GRID)
        cell.set_linewidth(0.6)
        if r == 0:
            cell.set_text_props(color=INK2, fontweight='bold')
            cell.set_facecolor('#f0efec')
        else:
            cell.set_facecolor(SURFACE)
            if highlight:
                col = highlight(r - 1, c, cells[r - 1][c])
                if col:
                    cell.set_facecolor(col)
    t.scale(1, 1.35)
    return t


def chart_h2(R, F):
    rows = []
    for rule in RULES:
        pr = R['H2']['perCatchRule'][rule]
        d = pr['diagnostics']
        excluded = d['excludedMissing']
        excluded = excluded if isinstance(excluded, list) else excluded['publicEntries']
        rows.append({'rule': rule, 'verdict': pr['verdict'], 'p': pr['predicates'], 'compared': d['comparedEntries'],
                     'U': count(d['U']), 'clusters': len(d['clustersInU']),
                     'catches': {s: count(d['catches'][s]) for s in H2_STAGES},
                     'miss': {s: count(d['U']) - count(d['catches'][s]) for s in H2_STAGES}, 'best': d['best'],
                     'guardCaught': count(d['guardCaught']),
                     'guardMissing': len([e for e in F['h2']['guard'] if e in excluded]),
                     'guardSupIv': len([e for e in F['h2']['guard']
                                        if (e in pub(d['catches']['S2-adj']) or e in pub(d['catches']['S3'])) and e not in pub(d['catches']['S1'])]),
                     'unique': {s: count(d['unique'][s]) for s in H2_STAGES}, 'sup': d['supParts']})
    T = F['h2']
    fig = plt.figure(figsize=(12, 6.6))
    fig.text(0.02, 0.965, 'H2: on faults some original process caught, differently-roled stages catch different faults '
             '(decisionRules.H2)', fontsize=13, fontweight='bold')
    fig.text(0.02, 0.93, 'combined verdict (frozen join of the two catch rules):', fontsize=10, color=INK2)
    badge(fig, 0.37, 0.932, R['H2']['H2'], 11)
    fig.text(0.02, 0.895, 'No interval: H2 is decided by the predicate truth table, not by an estimate; the scoring has no CI. '
             'Primary set n = %d entries in %d clusters.' % (F['effectiveN']['h2Entries'], F['effectiveN']['h2Clusters']),
             fontsize=9, color=MUTED)
    for i, r in enumerate(rows):
        x0 = 0.05 + i * 0.49
        ax = fig.add_axes([x0, 0.57, 0.40, 0.24])
        ax.set_gid('%s:bars' % r['rule'])
        vals = [r['catches'][s] for s in H2_STAGES]
        bars = ax.barh(list(H2_STAGES)[::-1], vals[::-1], color=SERIES[0], height=0.55)
        ax.axvline(r['U'], color=INK2, lw=1, ls='--')
        for b, v in zip(bars, vals[::-1]):
            ax.text(b.get_width(), b.get_y() + b.get_height() / 2, ' %d' % v, va='center', fontsize=9, color=INK)
        ax.set_xlim(0, max([r['U'], 1] + vals) * 1.25)
        ax.grid(axis='x', color=GRID, lw=0.6)
        ax.set_axisbelow(True)
        ax.set_title('%s catch rule: catches per stage\n(of %d compared entries; dashed line = |U| = %d)'
                     % (r['rule'], r['compared'], r['U']), fontsize=10, loc='left')
        fig.text(x0, 0.49, 'per-rule verdict:', fontsize=9, color=INK2, va='center')
        badge(fig, x0 + 0.105, 0.49, r['verdict'], 9)
        p, s = r['p'], r['sup']
        cells = [
            ['LY low yield', '|U| = %d, clusters = %d' % (r['U'], r['clusters']),
             '< %s entries or < %s clusters' % (T['lyEntries'], T['lyClusters']), yn(p['LY'])],
            ['GM guard missing', 'guard entries MISSING: %d' % r['guardMissing'], 'any guard cell MISSING', yn(p['GM'])],
            ['GF guard failed', 'guard caught: %d of %d' % (r['guardCaught'], T['guardN']), '< %d caught' % T['guardN'],
             yn(p['GF'])],
            ['DOM dominance', 'misses S1/S2-adj/S3 = %d/%d/%d' % tuple(r['miss'][x] for x in H2_STAGES),
             '<= %s misses in ONE cluster' % T['domMaxMisses'], yn(p['DOM'])],
            ['SUP (i)', 'U minus best (%s) = %d' % (r['best'], r['miss'][r['best']]),
             '>= %s entries, >= %s clusters' % (T['supRestEntries'], T['supRestClusters']), yn(s['i'])],
            ['SUP (ii)', 'unique S1/S2-adj/S3 = %d/%d/%d' % tuple(r['unique'][x] for x in H2_STAGES), 'see decisionRules',
             yn(s['ii'])],
            ['SUP (iii)', 'classes where best differs: %d' % s['classesWhereBestDiffers'], 'see decisionRules', yn(s['iii'])],
            ['SUP (iv)', 'S2-adj/S3 yes, S1 no: %d of %d' % (r['guardSupIv'], T['guardN']), 'all %d guard entries' % T['guardN'], yn(s['iv'])],
            ['SUP', '', 'all of (i)-(iv)', yn(p['SUP'])],
        ]
        ax2 = fig.add_axes([x0 - 0.03, 0.03, 0.46, 0.42])
        ax2.set_gid('%s:predicates' % r['rule'])
        table(ax2, cells, ['predicate', 'value (from results.json)', 'threshold (decisionRules)', 'holds'],
              col_widths=[0.2, 0.38, 0.33, 0.09], fontsize=8,
              highlight=lambda ri, ci, v: '#f0efec' if ci == 3 and v == 'yes' else None)
    return fig


def chart_h3(R, F):
    blocks = (('primary pool (DEFECT-led items)', R['H3primary']), ('all-items pool (SENSITIVITY)', R['H3allItemsSensitivity']))
    T = F['h3']
    fig, axes = plt.subplots(2, 2, figsize=(13, 8.6))
    fig.subplots_adjust(top=0.71, bottom=0.1, hspace=0.85, wspace=0.18, left=0.06, right=0.98)
    fig.text(0.02, 0.965, 'H3: precision raw vs adjudicated per component (decisionRules.H3.componentStatus)',
             fontsize=13, fontweight='bold')
    fig.text(0.02, 0.93, 'H3 (primary, frozen combiner):', fontsize=10, color=INK2)
    badge(fig, 0.215, 0.932, R['H3primary']['H3'], 11)
    fig.text(0.02, 0.89, 'all-items pool (sensitivity, decides nothing):', fontsize=10, color=INK2)
    badge(fig, 0.27, 0.892, R['H3allItemsSensitivity']['H3'], 9)
    fig.text(0.02, 0.865, 'Bars: r/n per component; 0/0 is undefined and drawn as no bar. No CI in the --score output. '
             'n/c = not computed (PREC, REC, NULL are computed only when neither MC nor NE holds).\n' + textwrap.fill(
                 'Decision thresholds (decisionRules.H3.predicates): PREC = G >= %s AND gain > 0 in >= %s%% of ELIGIBLE '
                 'components; NULL = (precision_raw >= %s AND G < %s) OR (G < %s AND gain <= 0 in >= %s%% of ELIGIBLE '
                 'components); REC = recall_adj >= recall_raw - %s; MC = < %s resolved paired raw items or < %s components '
                 'with m >= %s; NE = E < %s or empty recall denominator.' % (
                     float(T['precG']), T['precPct'], float(T['nullRaw']), float(T['nullG']), float(T['nullG2']),
                     T['nullPct'], float(T['recDrop']), T['mcItems'], T['mcComponents'], T['mcM'], T['neE']), 190),
             fontsize=8.5, color=MUTED, va='top')
    for row, (name, block) in enumerate(blocks):
        for col, tr in enumerate(TREATMENTS):
            ax = axes[row][col]
            ax.set_gid('%s:%s' % (('primary', 'allItems')[row], tr))
            t = block[tr]
            ks = sorted(t['components'])
            for j, k in enumerate(ks):
                m, nR, rR, nA, rA = t['components'][k]
                for off, (r_, n_, colr) in ((-0.2, (rR, nR, SERIES[0])), (0.2, (rA, nA, SERIES[1]))):
                    if n_:
                        ax.bar(j + off, r_ / n_, width=0.36, color=colr)
                        ax.text(j + off, r_ / n_ + 0.02, '%d/%d' % (r_, n_), ha='center', va='bottom', fontsize=7,
                                color=INK2, rotation=90)
                    else:
                        ax.text(j + off, 0.03, '0/0', ha='center', va='bottom', fontsize=7, color=MUTED, rotation=90)
            ax.set_xticks(list(range(len(ks))))
            ax.set_xticklabels(['%s\nm=%d\n%s' % (k, t['components'][k][0], st) for k, st in zip(ks, t['statuses'])],
                               fontsize=7.5)
            ax.set_ylim(0, 1.45)
            ax.set_yticks([0, 0.2, 0.4, 0.6, 0.8, 1.0])
            ax.set_xlim(-0.6, len(ks) - 0.4)
            ax.set_ylabel('precision', fontsize=8)
            ax.grid(axis='y', color=GRID, lw=0.6)
            ax.set_axisbelow(True)
            pr = t['predicates']
            ax.set_title('%s, REAL-OTHER %s: %s  [row %s]\nE=%d  POS=%d  G=%s  precision_raw=%s  resolved=%d\n'
                         'MC=%s NE=%s PREC=%s REC=%s NULL=%s   excluded THIN/NSR/EMPTY-ADJ = %d/%d/%d\n'
                         'descriptive pooled gain=%s  unpaired items=%s  unjudged (not confirmed)=%s'
                         % (name, tr, t['verdict'], t['row'], t['E'], t['POS'], t['G'] or 'null',
                            t['precisionRaw'] or 'null', t['resolvedRawItems'], yn(pr['MC']), yn(pr['NE']),
                            yn3(pr['PREC']), yn3(pr['REC']), yn3(pr['NULL']), t['excluded']['THIN'],
                            t['excluded']['NO-SCORABLE-RAW'], t['excluded']['EMPTY-ADJ'],
                            t['descriptivePooledGain'] or 'null', t['report']['unpairedItems'],
                            t['report']['unjudgedNotConfirmed']),
                         fontsize=8, loc='left')
    fig.legend(handles=[Patch(color=SERIES[0], label='raw  rR/nR'), Patch(color=SERIES[1], label='adjudicated  rA/nA')],
               loc='upper right', bbox_to_anchor=(0.98, 0.985), frameon=False, fontsize=9)
    return fig


def chart_detection(R, side_note):
    ft = R['finderTable']
    finders = sorted(ft)
    tot = {v: {k: sum(ft[f][v][k] for f in ft) for k in ('caught', 'applicable', 'missing')} for v in FINDER_VIEWS}
    fig = plt.figure(figsize=(12, 1.9 + 0.55 * len(finders) + 2.6))
    fig.text(0.02, 0.97, 'Conditional detection rate per replay stage (estimand.definition; finder x stage table first)',
             fontsize=13, fontweight='bold', va='top')
    fig.text(0.02, 0.925, 'cells caught/applicable on the reachable entries, harmonised catch rule, primary repeat rule; MISSING '
             'cells excluded from both and counted. S1 on pool-found entries is a REPLICATION rate, not a detection by an '
             'independent stage.', fontsize=8.5, color=MUTED, va='top', wrap=True)
    h = 0.55 * len(finders) / fig.get_size_inches()[1]
    ax = fig.add_axes([0.25, 0.42, 0.55, min(h, 0.42)])
    ax.set_gid('finders')
    mat = np.full((len(finders), len(FINDER_VIEWS)), np.nan)
    for i, f in enumerate(finders):
        for j, v in enumerate(FINDER_VIEWS):
            c = ft[f][v]
            if c['applicable']:
                mat[i, j] = c['caught'] / c['applicable']
            txt = '%d/%d' % (c['caught'], c['applicable']) + ('\n%d MISSING' % c['missing'] if c['missing'] else '')
            val = mat[i, j]
            ax.text(j, i, txt if c['applicable'] or c['missing'] else 'n/a', ha='center', va='center', fontsize=8.5,
                    color='#ffffff' if (val == val and val > 0.55) else INK)
    cmap = ListedColormap(SEQ)
    cmap.set_bad('#f0efec')
    ax.imshow(np.ma.masked_invalid(mat), cmap=cmap, vmin=0, vmax=1, aspect='auto')
    ax.set_xticks(range(len(FINDER_VIEWS)))
    ax.set_xticklabels(FINDER_VIEWS)
    ax.xaxis.tick_top()
    ax.set_yticks(range(len(finders)))
    ax.set_yticklabels(finders, fontsize=8.5)
    for sp in ax.spines.values():
        sp.set_visible(False)
    ax.tick_params(length=0)
    ax2 = fig.add_axes([0.25, 0.07, 0.55, 0.25])
    ax2.set_gid('pooled')
    rates = [tot[v]['caught'] / tot[v]['applicable'] if tot[v]['applicable'] else 0 for v in FINDER_VIEWS]
    bars = ax2.bar(FINDER_VIEWS, rates, color=SERIES[0], width=0.5)
    for b, v in zip(bars, FINDER_VIEWS):
        t = tot[v]
        if not t['applicable']:
            b.set_visible(False)
        ax2.text(b.get_x() + b.get_width() / 2, b.get_height() + 0.03,
                 '%d/%d%s' % (t['caught'], t['applicable'], (', %d MISSING' % t['missing']) if t['missing'] else ''),
                 ha='center', fontsize=8.5, color=INK2)
    ax2.set_ylim(0, 1.2)
    ax2.set_title('all finders pooled', fontsize=10, loc='left')
    ax2.grid(axis='y', color=GRID, lw=0.6)
    ax2.set_axisbelow(True)
    fig.text(0.82, 0.2, side_note, fontsize=8, color=MUTED, va='center')
    return fig


def chart_safety(R):
    S = R['safetyFlags']
    fig, axes = plt.subplots(1, 3, figsize=(13, 4.2))
    fig.subplots_adjust(top=0.72, bottom=0.12, wspace=0.55, left=0.08, right=0.98)
    fig.text(0.02, 0.95, 'Safety flags (contaminationPathRule.safetyFlag): %d of %d scanned attempts flagged'
             % (S['flaggedAttempts'], S['attemptsScanned']), fontsize=13, fontweight='bold')
    fig.text(0.02, 0.905, 'The scan covers the stage and rater attempts the runner counted; the canary calls are not in it.',
             fontsize=8.5, color=MUTED)
    fig.text(0.02, 0.865, 'A flag decides nothing: no outcome, call, repeat, cell or verdict reads it, and it is not contamination. '
             'Best-effort, not a complete detector.', fontsize=8.5, color=MUTED)
    for ax, (key, title) in zip(axes, (('byStage', 'by stage'), ('byRole', 'by engine role'), ('bySubjectGroup', 'by subject group'))):
        d = S[key]
        ax.set_gid(key)
        ax.set_title(title, fontsize=10, loc='left')
        if not d:
            ax.axis('off')
            ax.text(0, 0.5, 'none flagged', color=MUTED, fontsize=10)
            continue
        ks = sorted(d, key=lambda k: (-d[k], k))
        bars = ax.barh([textwrap.fill(k, 18) for k in ks][::-1], [d[k] for k in ks][::-1], color=SERIES[0], height=0.55)
        for b in bars:
            ax.text(b.get_width(), b.get_y() + b.get_height() / 2, ' %d' % b.get_width(), va='center', fontsize=8.5)
        ax.tick_params(axis='y', labelsize=8)
        ax.set_xlim(0, max(d.values()) * 1.3)
        ax.grid(axis='x', color=GRID, lw=0.6)
        ax.set_axisbelow(True)
    return fig


def chart_appendix(R):
    A = R['descriptiveGateAppendix']
    fig = plt.figure(figsize=(12, 6.2))
    fig.text(0.02, 0.96, 'Descriptive gate appendix (S4/S5)', fontsize=13, fontweight='bold', va='top')
    fig.text(0.02, 0.91, A['label'], fontsize=9, color=STATUS['critical'], fontweight='bold', va='top', wrap=True)
    # Counts only: the frozen rows are reduced to their entry verdicts, so no entry, subject or check of a row is drawn.
    by = {}
    for r in A['rows']:
        known = 'known in advance' if r['outcomeKnownInAdvance'] is True else 'determinable in advance, not computed'
        v = by.setdefault(r['entryVerdict'], {})
        v[known] = v.get(known, 0) + 1
    fig.text(0.02, 0.8, 'The %d frozen rows, by entry verdict' % len(A['rows']), fontsize=10, fontweight='bold', va='bottom')
    ax = fig.add_axes([0.02, 0.6, 0.96, 0.18])
    ax.set_gid('rows')
    table(ax, [[k, str(sum(v.values())), ', '.join('%s %d' % kv for kv in sorted(v.items()))] for k, v in sorted(by.items(), key=lambda kv: -sum(kv[1].values()))],
          ['entry verdict', 'rows', 'outcome'], [0.3, 0.1, 0.6], fontsize=8.5)
    c = A['perCheckCountsOverOdinRndSubjects']
    cells = [[k, ', '.join('%s %d' % kv for kv in v.items())] for k, v in c.items()]
    iu = A['subjectIntroducedUnbound']
    cells.append(['introduced unbound anchors', 'none on %d subjects, some on %d, not computed on %d'
                  % (iu['emptyList'], iu['nonEmpty'], iu['null'])])
    for k, v in A['otherSubjectFlags'].items():
        cells.append(['%s flags on other subjects' % k, 'FP %d, KNOWN-FAULT %d' % (v['FP'], v['KNOWN-FAULT'])])
    ax2 = fig.add_axes([0.02, 0.08, 0.96, 0.4])
    ax2.set_gid('checks')
    fig.text(0.02, 0.5, 'Counts over the %d public odin-rnd subjects' % A['odinRndSubjects'], fontsize=10,
             fontweight='bold', va='bottom')
    table(ax2, cells, ['check', 'count'], [0.3, 0.7], fontsize=8.5)
    return fig


def chart_spend(PUB):
    S = PUB['spend']
    fig = plt.figure(figsize=(12, 4.6))
    T = PUB['postReviewAdditions']['capReconciliation']['total']
    fig.text(0.02, 0.94, 'Runner-counted spend and attempts against the study-wide caps', fontsize=13, fontweight='bold')
    fig.text(0.02, 0.905, textwrap.fill('Bars: runner-only counts (the stage and rater ledgers its cap check read). MISSING repeats: %d. Engines A and B '
             'are charged their marginal USD 0 (flat subscriptions, ruling R-G), so the USD bar understates their cost.'
             % len(PUB['results']['missingRepeats']), 170), fontsize=8.5, color=MUTED, va='top')
    if T['usd']['status'] != 'not-established':
        raise SystemExit('spend chart: unknown USD cap status %r' % T['usd']['status'])
    fig.text(0.02, 0.83, textwrap.fill('With the canary calls and the refusals recorded apart: %d of %d attempts (%s). USD cap: %s.'
             % (T['attempts']['count'], T['attempts']['cap'], 'cap reached' if T['attempts']['reached'] else 'cap not reached',
                T['usd']['statement']), 170), fontsize=8.5, color=MUTED, va='top')
    for i, (what, key, cap, fmt) in enumerate((('runner-counted engine attempts (stage + rater)', 'attemptsThisPass', S['attemptCap'], '%d'),
                                               ('runner-counted USD charged', 'usdThisPass', S['usdCap'], '%.2f'))):
        ax = fig.add_axes([0.06, 0.55 - i * 0.3, 0.62, 0.13])
        ax.set_gid(('attempts', 'usd')[i])
        left = 0
        for j, p in enumerate(S['passes']):
            w = p[key]
            ax.barh([0], [w], left=left, color=SERIES[j % len(SERIES)] if j < 4 else ('#6da7ec', '#184f95')[j - 4],
                    height=0.6, edgecolor=SURFACE, lw=1.5, label=p['pass'] if i == 0 else None)
            left += w
        ax.axvline(cap, color=STATUS['critical'], lw=1.5)
        ax.text(cap, 0.45, ' cap %s' % (fmt % cap), color=STATUS['critical'], fontsize=8.5, va='bottom')
        ax.set_xlim(0, cap * 1.1)
        ax.set_yticks([])
        tot = S['attempts'] if key == 'attemptsThisPass' else S['usd']
        ax.set_title('%s: %s of %s' % (what, fmt % tot, fmt % cap), fontsize=10, loc='left')
        ax.grid(axis='x', color=GRID, lw=0.6)
        ax.set_axisbelow(True)
    fig.legend(loc='center left', bbox_to_anchor=(0.71, 0.45), fontsize=8.5, frameon=False, title='pass, in order',
               title_fontsize=9)
    return fig


def _shown(t):
    return bool(t.get_text()) and t.get_visible()


def drawn_items(fig):
    """Every visible text on the figure, with where it is: {panel, kind, text}. panel is the axes id set when the chart
    was drawn ('figure' for text placed on the figure); kind is title, xtick, ytick, xlabel, ylabel, text, cell (with its
    row and column) or legend. Nothing is deduplicated, so a value drawn twice is listed twice."""
    items = [{'panel': 'figure', 'kind': 'text', 'text': t.get_text()} for t in fig.texts if _shown(t)]
    for lg in fig.legends:
        if _shown(lg.get_title()):
            items.append({'panel': 'figure', 'kind': 'legend', 'text': lg.get_title().get_text()})
        for t, h in zip(lg.get_texts(), lg.legend_handles):
            if _shown(t):
                items.append({'panel': 'figure', 'kind': 'legend', 'text': t.get_text(),
                              'color': matplotlib.colors.to_hex(h.get_facecolor())})
    for ax in fig.axes:
        gid = ax.get_gid()
        if not gid:
            raise SystemExit('an axes without an id')
        for loc in ('left', 'center', 'right'):
            if ax.get_title(loc):
                items.append({'panel': gid, 'kind': 'title', 'text': ax.get_title(loc)})
        if ax.axison:
            for kind, labels, lim, i in (('xtick', ax.get_xticklabels(), ax.get_xlim(), 0), ('ytick', ax.get_yticklabels(), ax.get_ylim(), 1)):
                lo, hi = min(lim), max(lim)
                for t in labels:                         # a tick outside the axis limits is not drawn
                    at = float(t.get_position()[i])
                    if _shown(t) and lo - 1e-9 <= at <= hi + 1e-9:
                        items.append({'panel': gid, 'kind': kind, 'text': t.get_text(), 'at': at})
            for kind, t in (('xlabel', ax.xaxis.label), ('ylabel', ax.yaxis.label)):
                if _shown(t):
                    items.append({'panel': gid, 'kind': kind, 'text': t.get_text()})
        items += [{'panel': gid, 'kind': 'text', 'text': t.get_text(), 'x': float(t.get_position()[0]), 'y': float(t.get_position()[1])}
                  for t in ax.texts if _shown(t)]
        for tb in ax.tables:
            for (r, c), cell in sorted(tb.get_celld().items()):
                if _shown(cell.get_text()):
                    items.append({'panel': gid, 'kind': 'cell', 'row': r, 'col': c, 'text': cell.get_text().get_text()})
    return items


def drawn_marks(fig):
    """What each bar and heat-map cell encodes, read back from the drawn artists, never from the inputs: the bar's length
    (width of a horizontal bar, height of a vertical one) and the category label at its position, or the heat-map value
    at each (row label, column label). Each mark is {panel, label, value} (plus series for H3, row and col for cells)."""
    out = []
    for ax in fig.axes:
        gid = ax.get_gid()
        xt = {round(t.get_position()[0], 6): t.get_text() for t in ax.get_xticklabels()}
        yt = {round(t.get_position()[1], 6): t.get_text() for t in ax.get_yticklabels()}
        for im in ax.images:
            arr = im.get_array()
            for i in range(arr.shape[0]):
                for j in range(arr.shape[1]):
                    v = None if np.ma.is_masked(arr[i, j]) else float(arr[i, j])
                    out.append({'panel': gid, 'row': yt[float(i)], 'col': xt[float(j)], 'value': v})
        for cont in ax.containers:
            for b in cont.patches:
                x, y, w, h = b.get_x(), b.get_y(), b.get_width(), b.get_height()
                if cont.orientation == 'horizontal':
                    m = {'panel': gid, 'label': yt.get(round(y + h / 2, 6)) if len(yt) > 1 else cont.get_label(), 'value': float(w),
                         'start': float(x)}
                else:
                    cx = x + w / 2
                    j = round(cx)
                    m = {'panel': gid, 'label': xt[round(float(j), 6)], 'value': float(h), 'start': float(y)}
                    if abs(cx - j) > 1e-9:
                        m['series'] = 'raw' if cx < j else 'adjudicated'
                m['visible'] = bool(b.get_visible())
                m['color'] = matplotlib.colors.to_hex(b.get_facecolor())
                out.append(m)
    named = {m['color']: m['label'] for m in out if 'color' in m and m.get('label') and not str(m['label']).startswith('_')}
    for m in out:
        if str(m.get('label', '')).startswith('_'):
            m['label'] = named[m['color']]          # an unlabelled stacked segment: the labelled segment of its colour
            m['labelFrom'] = 'colour'
    return out


def save(fig, path, foot=FOOT):
    fig.text(0.01, 0.003, textwrap.fill(foot, 190), fontsize=7, color=MUTED, ha='left', va='bottom')
    fig.canvas.draw()
    items, marks = drawn_items(fig), drawn_marks(fig)
    text = list(dict.fromkeys(it['text'] for it in items))     # every visible string, each once
    axes = {}
    for ax in fig.axes:
        if not ax.axison:
            continue
        lines = []
        for ln in ax.lines:                              # reference lines: axvline / axhline
            xs, ys = ln.get_xdata(), ln.get_ydata()
            if len(set(map(float, xs))) == 1:
                lines.append({'vertical': True, 'at': float(xs[0])})
            elif len(set(map(float, ys))) == 1:
                lines.append({'vertical': False, 'at': float(ys[0])})
        axes[ax.get_gid()] = {'xlim': [float(v) for v in ax.get_xlim()], 'ylim': [float(v) for v in ax.get_ylim()], 'lines': lines}
    fig.savefig(path, dpi=110, metadata={'Software': None})
    plt.close(fig)
    return text, items, marks, axes


def render(out_dir, side_note=SIDE_NOTE):
    with open(RESULTS) as fh:
        PUB = json.load(fh)
    with open(PREREG) as fh:
        F = plan_facts(json.load(fh))
    R = PUB['results']
    style()
    figs = {'detection.png': lambda: chart_detection(R, side_note), 'h2.png': lambda: chart_h2(R, F),
            'h3.png': lambda: chart_h3(R, F), 'safety.png': lambda: chart_safety(R),
            'appendix.png': lambda: chart_appendix(R), 'spend.png': lambda: chart_spend(PUB)}
    charts = []
    for name in CHARTS:
        path = os.path.join(out_dir, name)
        text, items, marks, axes = save(figs[name](), path, FOOT_SPEND if name == 'spend.png' else FOOT)
        with open(path, 'rb') as fh:
            png = fh.read()
        w, h = int.from_bytes(png[16:20], 'big'), int.from_bytes(png[20:24], 'big')
        charts.append({'file': '%s/%s' % (ASSETS, name), 'sha256': hashlib.sha256(png).hexdigest(), 'bytes': len(png),
                       'width': w, 'height': h, 'text': text, 'items': items, 'marks': marks, 'axes': axes})
    return {
        'schemaVersion': 1,
        'kind': 'odin-rnd.chart-manifest',
        'experiment': 'EXP 026',
        'what': 'The six charts of the EXP 026 note, drawn by the renderer below from the two public records only. Read back from each figure after drawing: items, every visible string with its panel (and table row and column); marks, the length of every bar and the value of every heat-map cell with the category label at its position; text, the item strings, each once. CI checks the PNG bytes against these pins and the items and marks against the records; it does not redraw the PNGs or read their pixels. renderer.redraw redraws them and compares bytes.',
        'renderer': {'path': SCRIPT, 'sha256': sha256(SCRIPT), 'matplotlib': matplotlib.__version__,
                     'numpy': np.__version__, 'redraw': 'python3 %s --check' % SCRIPT},
        'inputs': {RESULTS: sha256(RESULTS), PREREG: sha256(PREREG)},
        'charts': charts,
    }


def dump(manifest):
    return json.dumps(manifest, indent=1, ensure_ascii=False) + '\n'


def main(argv):
    if argv == ['--check']:
        with tempfile.TemporaryDirectory() as tmp:
            m = render(tmp)
            bad = [c['file'] for c in m['charts']
                   if open(os.path.join(tmp, os.path.basename(c['file'])), 'rb').read() != open(c['file'], 'rb').read()]
        with open(MANIFEST) as fh:
            if fh.read() != dump(m):
                bad.append(MANIFEST)
        print('charts: %s' % ('the committed bytes' if not bad else 'DIFFER: ' + ', '.join(bad)))
        return 1 if bad else 0
    if argv:
        print(__doc__)
        return 2
    m = render(ASSETS)
    with open(MANIFEST, 'w') as fh:
        fh.write(dump(m))
    print('wrote %d charts and %s' % (len(m['charts']), MANIFEST))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
