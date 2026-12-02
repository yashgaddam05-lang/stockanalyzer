// The 3x Hunter team's public email addresses: one source for the site, the chat assistant, the voice agent and llms.txt.
// All three land in the same Zoho inbox (customercare@ and mailto@ are aliases of yash.gaddam@).

export const CONTACT = {
  support: { email: 'customercare@3xhunter.com', label: 'Customer care', use: 'account, billing, plan, login, bugs and data deletion' },
  general: { email: 'mailto@3xhunter.com', label: 'General', use: 'feedback, partnerships, press and anything else' },
  founder: { email: 'yash.gaddam@3xhunter.com', label: 'Founder', use: 'a direct line to Yash Gaddam, the founder' },
} as const;

export const SUPPORT_EMAIL = CONTACT.support.email;

export const CONTACT_LIST = [CONTACT.support, CONTACT.general, CONTACT.founder];

/** Plain-text block for AI prompts (chat assistant and voice agent knowledge). */
export const CONTACT_KNOWLEDGE = `# Contacting the 3x Hunter team
${CONTACT_LIST.map((c) => `- ${c.label}: ${c.email} (${c.use}).`).join('\n')}
When someone asks how to reach the team, give the address that fits their need; for anything unclear, customer care.`;
