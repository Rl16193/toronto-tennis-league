import React from 'react';
import { Link } from 'react-router-dom';
import { Instagram, Mail, MessageCircle } from 'lucide-react';

// Every site-wide link and contact detail, plus the components that render them.
// Mirrored in index.html and functions/lib/constants.js — change all three together.
/** Bare host, for display in the footer line. */
export const SITE_HOST = 'racquetsandstrings.ca';
export const CONTACT_EMAIL = 'events@racquetsandstrings.ca';
export const INSTAGRAM_URL = 'https://www.instagram.com/racqnstringstoronto';
/** Contribution destination for the homepage Contribute button (SupportBand, HomeElements.tsx),
 *  hidden while this is empty. Drop the payment link in here (Stripe/PayPal/etc.) when it is
 *  ready. */
export const CONTRIBUTE_URL = '';
/** The current Terms/Privacy Policy took effect on this date (local midnight). A member whose
 *  contacts.consent_at is earlier, or null, is asked to agree again (ConsentSheet). */
export const PRIVACY_EFFECTIVE = new Date(2026, 10, 14);

const linkCls = (className: string) =>
  `inline-flex items-center gap-1.5 hover:underline transition-colors ${className}`;

export const InstagramLink: React.FC<{ className?: string }> = ({ className = '' }) => (
  <a href={INSTAGRAM_URL} target="_blank" rel="noopener noreferrer" className={linkCls(className)}>
    <Instagram className="w-3.5 h-3.5 shrink-0" />
    Instagram
  </a>
);

/** `href` comes from useWhatsAppInvite; the link must never be a constant in src/. */
export const WhatsAppLink: React.FC<{ href: string; className?: string }> = ({ href, className = '' }) => (
  <a href={href} target="_blank" rel="noopener noreferrer" className={linkCls(className)}>
    <MessageCircle className="w-3.5 h-3.5 shrink-0" />
    WhatsApp
  </a>
);

/** `label` lets the Contact page show the address instead of the word "Contact". */
export const ContactLink: React.FC<{ className?: string; label?: string }> = ({
  className = '',
  label = 'Contact',
}) => (
  <a href={`mailto:${CONTACT_EMAIL}`} className={linkCls(className)}>
    <Mail className="w-3.5 h-3.5 shrink-0" />
    {label}
  </a>
);

/**
 * One-line site footer: host - city, the three legal/contact routes, and Instagram.
 * Lives here because every link it renders is already a constant in this file.
 * `/privacy` and `/contact` have no other public entry point, so this is their way in.
 */
export const SiteFooterLine: React.FC<{ className?: string }> = ({ className = '' }) => (
  <div className={`flex flex-col items-center gap-2 text-xs font-semibold text-fg/70 ${className}`}>
    <span className="">
      {SITE_HOST} &middot; Toronto
    </span>
    <nav className="flex items-center gap-3" aria-label="Site information">
      <Link to="/terms" className="hover:underline transition-colors">Terms</Link>
      <span aria-hidden="true">&middot;</span>
      <Link to="/privacy" className="hover:underline transition-colors">Privacy</Link>
      <span aria-hidden="true">&middot;</span>
      <Link to="/contact" className="hover:underline transition-colors">Contact</Link>
      <span aria-hidden="true">&middot;</span>
      <InstagramLink />
    </nav>
  </div>
);
