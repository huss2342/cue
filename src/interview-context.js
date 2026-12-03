// interview-context.js
// Builds context-aware, category-specific system prompt blocks for every
// direction an interview can take. Reads the live transcript to detect which
// category is in play and injects only the fields that are relevant.

// ── Question category detection ───────────────────────────────────────────────
const CATEGORY_PATTERNS = {
  behavioral: [
    /tell me about a time/i, /give me an example/i, /describe a situation/i,
    /when you (had|have|faced|dealt|worked|led|managed|failed|struggled)/i,
    /biggest (challenge|achievement|failure|mistake|success)/i,
    /how did you handle/i, /walk me through a time/i, /have you ever/i,
    /conflict with/i, /difficult (coworker|colleague|manager|teammate)/i,
    /under pressure/i, /tight deadline/i, /disagree(d)? with/i,
    /took initiative/i, /learned (quickly|fast|new)/i, /gave feedback/i,
    /leadership (without|experience)/i, /proud of/i,
    /most (challenging|difficult|proud|rewarding)/i,
    /example of (when|a time|how)/i,
    /situation (where|when|in which)/i,
  ],
  motivation: [
    /why (do you want|are you interested|this company|this role|us|here)/i,
    /why (are you leaving|did you leave|move on)/i,
    /what (attracted|draws|interests|excites|appeals) (you|to)/i,
    /where do you see yourself/i, /5 years/i, /career goals/i,
    /ideal (role|company|environment|manager|team)/i,
    /what (kind of|type of) (work|manager|team)/i,
    /motivates you/i, /passionate about/i,
    /why (are you|looking for) (a new|new|this)/i,
    /why should we hire/i,
    /what (do you|would you) bring/i,
    /long.term (goal|plan|career)/i,
    /looking for (in|from) (your next|a new|this)/i,
    /new opportunity/i,
  ],
  situational: [
    /what would you do if/i, /how would you (handle|approach|deal with)/i,
    /imagine you/i, /hypothetically/i, /if you (joined|started|were)/i,
    /how would you prioritize/i, /production (outage|incident|down)/i,
    /codebase (is a mess|legacy|technical debt)/i,
    /disagree with (your manager|a decision)/i,
    /walked into/i, /first (30|60|90) days/i,
  ],
  experience: [
    /tell me about your (experience|background|role|work|time) (at|in|with|on)/i,
    /walk me through your (resume|background|experience|role|career|most recent)/i,
    /walk me through (your|the) (role|position|work|project)/i,
    /what (were you responsible|did you do|was your role)/i,
    /biggest (project|achievement) (at|there|in your)/i,
    /tech stack/i, /day.to.day/i, /what did you build/i,
    /tell me more about/i, /elaborate on/i,
    /tell me about yourself/i,
    /tell me about your (current|previous|last|recent) (role|job|position|company)/i,
    /tell me about your time at/i,
    /what have you been working on/i,
    /walk me through what you('ve)? (done|built|worked on)/i,
    /can you (elaborate|expand) on/i,
    /your (most recent|last|current|previous) (role|job|position)/i,
  ],
  compensation: [
    /salary (expectation|requirement|range)/i, /compensation/i,
    /how much (are you|do you) (making|expect|want)/i,
    /when can you start/i, /notice period/i, /start date/i,
    /other (offer|interview|option)/i, /interviewing elsewhere/i,
    /do you have (any )?questions/i, /questions for us/i, /questions for me/i,
    /anything (you'?d? like to|you want to) ask/i,
    /we have (a few minutes|some time) (left|for questions)/i,
  ],
  technical: [
    /system design/i, /design (a|an|the) (system|service|api|database|url|feed|chat|cache|queue)/i,
    /explain (how|what|why|the difference|the concept)/i,
    /tradeoff/i, /trade.off/i,
    /sql vs nosql/i, /difference between/i,
    /what is .{2,40}\?/i,
    /how does .{2,40} work/i,
    /how would you design/i,
    /complexity/i, /algorithm/i, /data structure/i,
    /scale (this|to|it|a)/i, /architecture/i,
    /when (would you use|should you use|to use)/i,
    /pros and cons/i, /advantages (of|and disadvantages)/i,
    /implement (a|an|the)/i, /how (is|are|do|does|would)/i,
  ],
};

function detectCategory(transcript) {
  if (!transcript || !transcript.length) return 'general';
  // The interviewer's latest question decides; older turns (up to 5 back) only matter
  // when the latest one is a short follow-up with no category of its own. Matching all
  // five together let one earlier "tell me about a time" label the next several
  // questions behavioral and pull the candidate's stories into generic answers.
  const recentThem = transcript
    .filter(t => t.channel === 'them' && t.text)
    .slice(-5)
    .reverse();
  for (const turn of recentThem) {
    for (const [category, patterns] of Object.entries(CATEGORY_PATTERNS)) {
      if (patterns.some(re => re.test(turn.text))) return category;
    }
  }
  return 'general';
}

// ── Resume parser (carried over from resume-context.js) ───────────────────────
const SECTION_PATTERNS = [
  { key: 'name',       re: null, label: null },
  { key: 'summary',    re: /(?:summary|objective|profile|about)[^\n]*\n([\s\S]{20,400}?)(?=\n[A-Z]|\n\n[A-Z]|$)/i,      label: 'Summary' },
  { key: 'experience', re: /(?:experience|work history|employment)[^\n]*\n([\s\S]{20,1800}?)(?=\n(?:education|skills|projects|certif|awards|$))/i, label: 'Experience' },
  { key: 'skills',     re: /(?:skills?|technical skills?|competencies|tech stack)[^\n]*\n([\s\S]{10,600}?)(?=\n(?:experience|education|projects|certif|awards|work|$))/i, label: 'Skills' },
  { key: 'education',  re: /(?:education|academic)[^\n]*\n([\s\S]{10,400}?)(?=\n(?:experience|skills|projects|certif|awards|work|$))/i, label: 'Education' },
  { key: 'projects',   re: /(?:projects?|portfolio)[^\n]*\n([\s\S]{10,800}?)(?=\n(?:experience|education|skills|certif|awards|work|$))/i, label: 'Projects' },
];

function parseResume(text) {
  if (!text || !text.trim()) return null;
  const clean = text.trim();
  const sections = {};
  const firstLine = clean.split('\n').find(l => l.trim().length > 1 && l.trim().length < 80);
  if (firstLine) sections.name = firstLine.trim();
  for (const { key, re } of SECTION_PATTERNS) {
    if (!re) continue;
    const m = re.exec(clean);
    if (m && m[1]) sections[key] = m[1].trim().replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
  }
  return { sections, raw: clean, parsed: Object.keys(sections).length > 1 };
}

function clip(text, limit) {
  if (!text) return '';
  if (text.length <= limit) return text;
  return text.slice(0, limit).trimEnd() + '…';
}

// ── Context builders by category ──────────────────────────────────────────────

function buildResumeBlock(resumeText, limit = 2400) {
  if (!resumeText || !resumeText.trim()) return '';
  const parsed = parseResume(resumeText);
  if (!parsed) return '';
  if (parsed.parsed) {
    const parts = [];
    let rem = limit;
    const order = ['name', 'summary', 'experience', 'skills', 'projects', 'education'];
    for (const key of order) {
      if (rem <= 0) break;
      const val = parsed.sections[key];
      if (!val) continue;
      const sp = SECTION_PATTERNS.find(s => s.key === key);
      const label = sp && sp.label;
      const chunk = label ? `${label}:\n${clip(val, Math.min(rem - label.length - 2, 800))}` : clip(val, 80);
      parts.push(chunk);
      rem -= chunk.length;
    }
    return parts.join('\n\n');
  }
  return clip(parsed.raw, limit);
}

// Large on purpose: Gemini-class context makes ~3k tokens cheap, and a clipped
// brief is exactly what produces confident wrong answers about the demo.
const PROJECT_BRIEF_LIMIT = 16000;

// The background above is long (the demo project brief alone is ~13K chars), and without
// this note the model pulled the candidate's projects into every answer, including
// generic "how does X work" questions.
const RELEVANCE_NOTE =
  '=== How to use this background ===\n' +
  'This background is reference material, not a script. Use it only when the question is about the candidate: ' +
  'their experience, projects, stories, choices, or the project on the shared screen. ' +
  'For general questions (how something works, a definition, a comparison, a design exercise, a hypothetical, ' +
  'small talk), answer the question itself in general terms and do not steer toward the candidate\'s projects. ' +
  'At most, add one short example from their experience when it is a direct and natural fit. ' +
  'Never mention a project just to show it off.';

function buildJDBlock(jd, limit = 600) {
  if (!jd || !jd.trim()) return '';
  return 'Target Role / Job Description:\n' + clip(jd.trim().replace(/\s+/g, ' '), limit);
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * buildInterviewContext(settings, mode, transcript)
 * Returns a system-prompt string with only the context fields relevant to
 * the detected interview category. Returns null for leetcode mode.
 */
function buildInterviewContext(settings, mode, transcript) {
  // Coding problems never need personal context
  if (mode === 'leetcode') return null;

  const category = detectCategory(transcript || []);

  const resume    = settings.resumeText || '';
  const jd        = settings.jobDescription || '';
  const stories   = settings.starStories || '';
  const whyCo     = settings.whyCompany || '';
  const whyLeave  = settings.whyLeaving || '';
  const workStyle = settings.workStyle || '';
  const salary    = settings.salaryTarget || '';
  const questions = settings.questionsToAsk || '';
  const brief     = settings.projectBrief || '';

  const hasResume  = resume.trim().length > 0;
  const hasStories = stories.trim().length > 0;
  const hasJD      = jd.trim().length > 0;

  const blocks = [];

  // Always include resume if available (but size varies by category)
  if (hasResume) {
    const resumeLimit = (category === 'behavioral' || category === 'experience') ? 2400 : 1400;
    const rb = buildResumeBlock(resume, resumeLimit);
    if (rb) blocks.push('=== Your Background ===\n' + rb);
  }

  // Demo project — always included in full. The user screen-shares this project,
  // so questions about what is on screen ("how does this work", "why did you…")
  // must be answered from its real architecture, whatever the question category.
  if (brief.trim()) {
    blocks.push(
      '=== Demo Project (the candidate built this; the shared screen may be showing it) ===\n' +
      clip(brief.trim(), PROJECT_BRIEF_LIMIT) + '\n' +
      'When the screen or the question is about this project, answer as its author using these real details ' +
      '(names, flows, tradeoffs, numbers). Never invent features, files, or metrics that are not listed here. ' +
      'For stories (hardest bug, leadership, conflict, deadlines) use only the stories written here; never invent ' +
      'durations, hours, team sizes, dates, outcomes, or bugs. If a detail is not listed, speak in general terms instead of making one up.'
    );
  }

  // Job description — always include when available
  if (hasJD) {
    blocks.push(buildJDBlock(jd, category === 'technical' ? 300 : 600));
  }

  // Category-specific injections
  switch (category) {

    case 'behavioral':
      if (hasStories) {
        blocks.push(
          '=== Your STAR Stories (use these for behavioral questions) ===\n' +
          clip(stories.trim(), 2000) + '\n' +
          'IMPORTANT: When answering behavioral questions, use these real stories. ' +
          'Structure your answer: Situation → Task → Action → Result. ' +
          'Be specific, use numbers/metrics when available, keep it under 2 minutes spoken.'
        );
      } else {
        blocks.push(
          '(No STAR stories provided — construct a plausible story from the candidate\'s experience above. ' +
          'Be specific and grounded, avoid generic statements.)'
        );
      }
      if (workStyle) blocks.push('Work Style / Values:\n' + clip(workStyle, 400));
      break;

    case 'motivation':
      if (whyCo)    blocks.push('Why This Company:\n' + clip(whyCo, 500));
      if (whyLeave) blocks.push('Why Leaving Current Role:\n' + clip(whyLeave, 300));
      if (workStyle) blocks.push('Ideal Work Environment / Values:\n' + clip(workStyle, 400));
      break;

    case 'situational':
      if (workStyle) blocks.push('Decision-Making Style / Values:\n' + clip(workStyle, 500));
      if (hasStories) blocks.push('Relevant Past Experience:\n' + clip(stories, 800));
      break;

    case 'experience':
      // Already have full resume — no extra blocks needed
      if (hasStories) blocks.push('Key Stories / Highlights:\n' + clip(stories, 1000));
      break;

    case 'compensation':
      if (salary)    blocks.push('Salary Target:\n' + salary);
      if (questions) blocks.push('Questions to Ask Interviewer:\n' + clip(questions, 600));
      break;

    case 'technical':
      // Resume skills section is most relevant here — already included above
      break;

    case 'general':
    default:
      if (hasStories) blocks.push('Key Experience Highlights:\n' + clip(stories, 600));
      if (workStyle)  blocks.push('Work Style:\n' + clip(workStyle, 300));
      break;
  }

  if (!blocks.length) return null;

  const tailorNote = hasJD
    ? '\nWhere it fits naturally, show fit with the target role above.'
    : '';

  return blocks.join('\n\n') + tailorNote + '\n\n' + RELEVANCE_NOTE;
}

// ── Legacy compat ─────────────────────────────────────────────────────────────
function buildResumeContext(resumeText, jobDescription, mode) {
  if (!resumeText || !String(resumeText).trim()) return null;
  if (typeof jobDescription === 'number') {
    const cleaned = String(resumeText).trim().replace(/\s+/g, ' ');
    const limit = jobDescription || 1200;
    const clipped = cleaned.length > limit ? cleaned.slice(0, limit).trimEnd() + '…' : cleaned;
    return ['Candidate resume context:', clipped, 'Use this resume information when answering questions about the candidate.'].join('\n');
  }
  // Lightweight: no transcript available, just wrap resume+JD
  const rb = buildResumeBlock(resumeText, 1800);
  const jb = buildJDBlock(jobDescription || '', 600);
  const parts = [];
  if (rb) parts.push('=== Your Background ===\n' + rb);
  if (jb) parts.push(jb);
  if (!parts.length) return null;
  return parts.join('\n\n');
}

module.exports = { buildInterviewContext, buildResumeContext, detectCategory, parseResume, PROJECT_BRIEF_LIMIT };
