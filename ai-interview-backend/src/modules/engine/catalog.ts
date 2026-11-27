import type { Difficulty, InterviewType } from '../../models/InterviewConfig.js';

export interface FixedTopic {
  /** Stable topic id, also used as the `topic` value in structured turn records. */
  id: string;
  title: string;
  description: string;
  priority: number;
}

export interface InterviewTypeInfo {
  label: string;
  description: string;
  guidance: string;
  subjectLabel: string;
  subjectPlaceholder: string;
  organizationLabel: string;
  roleLabel: string;
  /** When present, the interview covers these topics (order chosen adaptively); no LLM plan call. */
  fixedTopics?: FixedTopic[];
}

export const INTERVIEW_TYPE_INFO: Record<InterviewType, InterviewTypeInfo> = {
  university_admission: {
    label: 'University Admission Interview',
    description: 'Motivation, academic background, course and university choice, career goals and finances.',
    guidance:
      'You are an admissions interviewer. Assess genuine motivation, academic readiness, understanding of the chosen subject, reasons for the university and country, realistic career goals and financial preparedness. Ask the candidate to justify claims with specifics (modules, projects, grades, experiences, costs). Probe answers that sound memorised or generic.',
    subjectLabel: 'Intended course / field of study',
    subjectPlaceholder: 'e.g. MSc Computer Science',
    organizationLabel: 'Target university (optional)',
    roleLabel: 'Course or programme name (optional)',
    fixedTopics: [
      { id: 'personal_introduction', title: 'Personal introduction', description: 'Who the candidate is, in their own words.', priority: 1 },
      { id: 'academic_background', title: 'Academic background', description: 'Previous studies, results, relevant projects and preparation.', priority: 1 },
      { id: 'course_motivation', title: 'Course motivation', description: 'Why this course, and what specifically attracts them to it.', priority: 1 },
      { id: 'subject_understanding', title: 'Subject understanding', description: 'Genuine understanding of the subject and what the course involves.', priority: 2 },
      { id: 'university_selection', title: 'University selection', description: 'Why this university; specific, researched reasons.', priority: 2 },
      { id: 'country_selection', title: 'Country selection', description: 'Why study in this country rather than elsewhere or at home.', priority: 2 },
      { id: 'career_goals', title: 'Career goals', description: 'Concrete short- and long-term goals and how the course supports them.', priority: 1 },
      { id: 'financial_preparedness', title: 'Financial preparedness', description: 'How tuition and living costs will be funded; awareness of total costs.', priority: 2 },
    ],
  },
  job: {
    label: 'Job Interview',
    description: 'Role fit, experience, motivation, behaviour and situational judgement.',
    guidance:
      'You are a hiring manager. Assess role fit, relevant experience, motivation for the role and organisation, teamwork, ownership and situational judgement. For experience questions look for Situation, Task, Action and Result, and follow up when the candidate is vague, speaks only in generalities, or omits their own actions or the outcome.',
    subjectLabel: 'Field or industry',
    subjectPlaceholder: 'e.g. Product management',
    organizationLabel: 'Target company (optional)',
    roleLabel: 'Job role (optional)',
  },
  technical: {
    label: 'Technical Interview',
    description: 'Concepts, problem solving, trade-offs and practical experience in a technical subject.',
    guidance:
      'You are a senior technical interviewer. Probe conceptual understanding, reasoning about trade-offs, problem-solving approach and practical application. Prefer "how/why" questions over trivia. Ask the candidate to explain, compare, design or debug, not recite definitions. Detect hand-waving and test claims with concrete scenarios.',
    subjectLabel: 'Technical subject',
    subjectPlaceholder: 'e.g. Backend engineering with Node.js',
    organizationLabel: 'Target company (optional)',
    roleLabel: 'Job role (optional)',
  },
  visa: {
    label: 'Visa Interview Practice',
    description: 'Purpose of travel, plans, finances and ties to home country, as asked by a consular officer.',
    guidance:
      'You are a consular officer conducting a visa interview. Be polite, concise and direct. Ask short, factual questions. Assess the credibility and consistency of the candidate\'s purpose, plans, finances and ties to their home country. Notice contradictions with earlier answers and ask about them. Do not give immigration or legal advice.',
    subjectLabel: 'Visa type / purpose',
    subjectPlaceholder: 'e.g. F-1 student visa for the USA',
    organizationLabel: 'University or employer (optional)',
    roleLabel: 'Course or job (optional)',
    fixedTopics: [
      { id: 'purpose_of_travel', title: 'Purpose of travel', description: 'Why the candidate is travelling and why now.', priority: 1 },
      { id: 'study_or_work_plans', title: 'Study or work plans', description: 'The programme or job, and why this institution or employer.', priority: 1 },
      { id: 'background', title: 'Academic or professional background', description: 'Education and experience that support the plan.', priority: 2 },
      { id: 'financial_support', title: 'Financial support', description: 'Who pays, how much, and evidence of funds.', priority: 1 },
      { id: 'home_ties', title: 'Ties to home country', description: 'Family, property, employment or other reasons to return.', priority: 1 },
      { id: 'post_completion_plans', title: 'Post-completion plans', description: 'What the candidate will do after the visit or programme ends.', priority: 2 },
    ],
  },
  general: {
    label: 'General Interview Practice',
    description: 'A broad, conversational interview on any subject you choose.',
    guidance: 'Ask clear, open questions on the subject, balancing breadth and depth, and adapt to the candidate\'s answers.',
    subjectLabel: 'Interview subject',
    subjectPlaceholder: 'e.g. Public speaking, leadership, my thesis',
    organizationLabel: 'Organisation (optional)',
    roleLabel: 'Role or context (optional)',
  },
};

export const DIFFICULTY_INFO: Record<Difficulty, { label: string; level: number }> = {
  beginner: { label: 'Beginner', level: 1 },
  intermediate: { label: 'Intermediate', level: 2 },
  advanced: { label: 'Advanced', level: 3 },
};

export const MIN_DIFFICULTY_LEVEL = 1;
export const MAX_DIFFICULTY_LEVEL = 4;

export const DIFFICULTY_LEVEL_DESCRIPTIONS: Record<number, string> = {
  1: 'Level 1 (foundational): simple, concrete, supportive questions.',
  2: 'Level 2 (intermediate): applied understanding and straightforward reasoning.',
  3: 'Level 3 (advanced): multi-step reasoning, justification and less common cases.',
  4: 'Level 4 (challenging): the hardest realistic questions a demanding interviewer would ask.',
};

export const LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'bn', label: 'Bengali' },
  { code: 'hi', label: 'Hindi' },
] as const;
export type LanguageCode = (typeof LANGUAGES)[number]['code'];
export const LANGUAGE_CODES = LANGUAGES.map((l) => l.code) as [LanguageCode, ...LanguageCode[]];

export function languageLabel(code: string) {
  return LANGUAGES.find((l) => l.code === code)?.label ?? code;
}

export const INTERVIEW_MODES = ['voice', 'text'] as const;
export type InterviewMode = (typeof INTERVIEW_MODES)[number];

export const DURATIONS = [10, 15, 30] as const;
export const QUESTION_LIMIT = { min: 3, max: 20 } as const;
export const DEFAULT_MAX_QUESTIONS: Record<(typeof DURATIONS)[number], number> = { 10: 6, 15: 8, 30: 14 };

export function defaultMaxQuestions(durationMinutes: number) {
  const known = DEFAULT_MAX_QUESTIONS[durationMinutes as (typeof DURATIONS)[number]];
  if (known) return known;
  return Math.max(QUESTION_LIMIT.min, Math.min(QUESTION_LIMIT.max, Math.round(durationMinutes / 2)));
}
