import axios from 'axios';
import LeadPost from '../models/lead-post.model';
import { getSetting } from './setting.service';
import ErrorResponse from '../utils/error-response.utils';
import { recordContactCompassLookup } from '../utils/contact-compass-usage.utils';
import { findPhonesWithContactOut } from '../utils/contactout-api.utils';
import { findPhonesWithApollo } from '../utils/apollo-api.utils';
import { runFreePhoneDiscovery } from '../utils/phone-discovery.utils';
import {
    enrichSocialProfileForLead,
    ENRICHABLE_PLATFORMS,
    getProfileContactSources,
    type SocialProfileData,
} from './social-profile-enrichment.service';
import {
    extractEmailFromText,
    extractPhoneFromText,
    extractWebsiteFromText,
    isVerifiedEmailStatus,
    leadHasPhone,
    mergePhoneEntry,
    pickFirstPhone,
    resolveLinkedInPublicIdFromLead,
    type EmailStatus,
    type PhoneSource,
} from '../utils/lead-enrichment.utils';
import { crawlWebsiteForContacts } from '../utils/website-contact-crawler.utils';
import {
    guessWorkEmails,
    parsePersonName,
    pickBestGuessedEmail,
} from '../utils/email-pattern.utils';
import { runDualEmailVerification, getDomainFromEmail, type FindSource } from '../utils/dual-email-verification.utils';
import { findEmailWithHunterMulti } from '../utils/hunter-api.utils';
import {
    buildEmailEntry,
    pickPrimaryEmailEntry,
    type LeadEmailEntry,
} from '../utils/lead-email-entry.utils';
import { enqueueLeadTitling } from '../utils/title-queue.utils';
import { requestLeadIntelligence } from '../utils/intelligence-queue.utils';

type EmailSource =
    | 'post_text'
    | 'apify_profile'
    | 'contact_compass'
    | 'hunter_finder'
    | 'compass_and_hunter'
    | 'pattern_guess'
    | 'threads_profile'
    | 'twitter_profile'
    | 'reddit_profile'
    | 'contactout'
    | 'apollo'
    | 'website_crawl';

const MAX_PAID_PHONE_LOOKUPS = parseInt(process.env.MAX_PAID_PHONE_LOOKUPS_PER_LEAD || '2', 10);

interface EmailCandidate {
    email: string;
    sources: Array<'contact_compass' | 'hunter_finder'>;
    compassStatus?: string;
    hunterScore?: number;
    hunterFinderStatus?: string;
    contactInfo: Record<string, any>;
    message: string;
}

export async function isEnrichmentProviderPaused(provider: string): Promise<boolean> {
    try {
        const paused = await getSetting('paused_enrichment_providers');
        if (Array.isArray(paused)) {
            const normalized = paused.map((p: any) => String(p).toLowerCase().replace(/[-_]/g, ''));
            const target = provider.toLowerCase().replace(/[-_]/g, '');
            return normalized.includes(target);
        }
    } catch {}
    return false;
}

async function tryHunterEmailDiscovery(lead: any, profileData?: SocialProfileData | null) {
    if (await isEnrichmentProviderPaused('hunter')) {
        console.log('[Enrichment] Hunter.io is paused by admin, skipping.');
        return { lead, applied: false, message: null };
    }

    const personName = parsePersonName(
        profileData?.name || lead.contact_info?.name || lead.author?.name
    );
    const domain = profileData?.company_domain || lead.contact_info?.company_domain;
    const company = profileData?.company_name || lead.contact_info?.company_name;

    const hunterFound = await findEmailWithHunterMulti({
        domain: domain || undefined,
        company: !domain ? company || undefined : undefined,
        firstName: personName?.first,
        lastName: personName?.last,
        fullName: personName ? undefined : profileData?.name || lead.contact_info?.name,
    });

    if (!hunterFound?.email) return { lead, applied: false, message: null };

    const result = await applyContactUpdate(lead, {
        email: hunterFound.email,
        email_source: 'hunter_finder',
        hunter_finder_status: hunterFound.verificationStatus,
        contact_info: {
            company_name: hunterFound.company || company,
            title: hunterFound.position,
            company_domain: domain,
        },
        message: `Email found via Hunter.io (score ${hunterFound.score}).`,
    });

    return { lead: result.data, applied: true, message: result.message };
}

async function lookupContactCompass(publicId: string) {
    if (await isEnrichmentProviderPaused('contact_compass')) {
        console.log('[Enrichment] Contact Compass is paused by admin, skipping.');
        return null;
    }

    const token = await getSetting('contact_compass_token');
    if (!token) return null;

    const response = await axios.post(
        'https://api.contactcompass.io/v1/people/search',
        { filters: { linkedin_public_id: publicId } },
        {
            headers: {
                'Content-Type': 'application/json',
                'x-api-token': token,
            },
        }
    );

    const data = response.data;
    await recordContactCompassLookup(data.result?.credits_left);

    if (!data.success || !data.result?.people?.length) return null;

    return data.result.people[0];
}

function keepCompassEmailOnRejection(
    verification: Awaited<ReturnType<typeof runDualEmailVerification>>,
    sources: EmailCandidate['sources']
) {
    if (verification.email_status !== 'invalid') return verification;
    if (!sources.includes('contact_compass')) return verification;

    return {
        ...verification,
        email_status: 'unverified' as const,
        verification_note: `${verification.verification_note} Kept as unverified (Contact Compass).`,
    };
}

async function applyContactUpdate(
    lead: any,
    update: {
        email?: string | null;
        phone?: string | null;
        phone_source?: PhoneSource;
        email_status?: EmailStatus | string;
        email_source?: EmailSource;
        found_by?: FindSource[];
        compass_status?: string | null;
        hunter_finder_status?: string | null;
        contact_info?: Record<string, any>;
        message: string;
    }
) {
    let email = update.email || null;
    let emailStatus = update.email_status;
    let message = update.message;

    if (email) {
        let verification = await runDualEmailVerification(email, {
            source: update.email_source,
            foundBy: update.found_by,
            compassStatus: update.compass_status,
            hunterFinderStatus: update.hunter_finder_status,
        });
        if (
            update.found_by?.includes('contact_compass') ||
            update.email_source === 'contact_compass' ||
            update.email_source === 'compass_and_hunter'
        ) {
            verification = keepCompassEmailOnRejection(verification, ['contact_compass']);
        }
        emailStatus = verification.email_status;
        const combinedNote = `${verification.find_note} ${verification.verification_note}`.trim();
        message = combinedNote;
        if (emailStatus === 'invalid') {
            email = null;
        }
        if (email) {
            const entry = buildEmailEntry(
                email,
                verification,
                update.email_source || 'unknown'
            );
            entry.is_primary = true;
            lead.contact_info = {
                ...lead.contact_info,
                ...update.contact_info,
                emails: [entry],
                email_conflict: false,
                found_by: verification.found_by,
                verified_by: verification.verified_by,
                find_note: verification.find_note,
                email_status: emailStatus || lead.contact_info?.email_status,
                email_source: update.email_source || lead.contact_info?.email_source,
                verification_note: verification.verification_note,
                email_verified_at: isVerifiedEmailStatus(String(emailStatus))
                    ? new Date().toISOString()
                    : lead.contact_info?.email_verified_at,
            };
        }
    } else if (!email) {
        lead.contact_info = {
            ...lead.contact_info,
            ...update.contact_info,
            email_status: emailStatus || lead.contact_info?.email_status,
            email_source: update.email_source || lead.contact_info?.email_source,
            verification_note: message,
        };
    }

    if (email) lead.email = email;
    if (update.phone) {
        const phoneMerge = mergePhoneEntry(
            lead.contact_info,
            update.phone,
            update.phone_source || 'post_text'
        );
        lead.contact_info = {
            ...lead.contact_info,
            ...phoneMerge,
        };
    }

    await lead.save();

    return {
        success: !!email || !!update.phone,
        data: lead,
        message,
        email_rejected: !!update.email && !email,
    };
}

function resolveEmailSource(sources: EmailCandidate['sources']): EmailSource {
    if (sources.includes('contact_compass') && sources.includes('hunter_finder')) {
        return 'compass_and_hunter';
    }
    if (sources.includes('contact_compass')) return 'contact_compass';
    return 'hunter_finder';
}

function rankCandidates(candidates: EmailCandidate[]): EmailCandidate[] {
    return [...candidates].sort((a, b) => {
        const scoreA = a.sources.length * 100 + (a.hunterScore || 0);
        const scoreB = b.sources.length * 100 + (b.hunterScore || 0);
        return scoreB - scoreA;
    });
}

function addHunterResultToMap(
    byEmail: Map<string, EmailCandidate>,
    hunterFound: { email: string; score: number; verificationStatus?: string; position?: string; company?: string },
    domain?: string,
    publicId?: string | null
) {
    const existing = byEmail.get(hunterFound.email);
    if (existing) {
        if (!existing.sources.includes('hunter_finder')) {
            existing.sources.push('hunter_finder');
        }
        existing.hunterScore = hunterFound.score;
        existing.hunterFinderStatus = hunterFound.verificationStatus;
        existing.message = 'Same email found by Contact Compass and Hunter.io.';
        if (hunterFound.position) existing.contactInfo.title = existing.contactInfo.title || hunterFound.position;
        if (hunterFound.company) existing.contactInfo.company_name = existing.contactInfo.company_name || hunterFound.company;
        return;
    }

    byEmail.set(hunterFound.email, {
        email: hunterFound.email,
        sources: ['hunter_finder'],
        hunterScore: hunterFound.score,
        hunterFinderStatus: hunterFound.verificationStatus,
        contactInfo: {
            company_name: hunterFound.company,
            title: hunterFound.position,
            company_domain: domain,
            linkedin_public_id: publicId || undefined,
        },
        message: `Email found via Hunter.io (score ${hunterFound.score}).`,
    });
}

async function collectDualFindCandidates(options: {
    publicId?: string | null;
    profileData?: any;
    lead: any;
}): Promise<EmailCandidate[]> {
    const { publicId, profileData, lead } = options;
    const byEmail = new Map<string, EmailCandidate>();

    const personName = parsePersonName(
        profileData?.name || lead.contact_info?.name || lead.author?.name
    );
    const domain = profileData?.company_domain || lead.contact_info?.company_domain;
    const company = profileData?.company_name || lead.contact_info?.company_name;

    const isHunterPaused = await isEnrichmentProviderPaused('hunter');
    const [compassPerson, hunterFound] = await Promise.all([
        publicId ? lookupContactCompass(publicId).catch((error: any) => {
            console.error('Contact Compass API Error:', error.response?.data || error.message);
            if (error.response?.status === 401) throw new ErrorResponse('Invalid Contact Compass API token', 401);
            return null;
        }) : Promise.resolve(null),
        !isHunterPaused ? findEmailWithHunterMulti({
            linkedinHandle: publicId || undefined,
            domain: domain || undefined,
            company: !domain ? company || undefined : undefined,
            firstName: personName?.first,
            lastName: personName?.last,
            fullName: personName ? undefined : profileData?.name || lead.contact_info?.name,
        }) : Promise.resolve(null),
    ]);

    if (compassPerson?.email) {
        const email = String(compassPerson.email).toLowerCase();
        byEmail.set(email, {
            email,
            sources: ['contact_compass'],
            compassStatus: compassPerson.email_status,
            contactInfo: {
                name: compassPerson.name,
                first_name: compassPerson.first_name,
                last_name: compassPerson.last_name,
                title: compassPerson.title,
                headline: compassPerson.headline,
                city: compassPerson.city,
                country: compassPerson.country,
                state: compassPerson.state,
                company_name: compassPerson.company_name,
                phone_numbers: compassPerson.phone_numbers,
                linkedin_public_id: compassPerson.linkedin_public_id,
                credits_left: compassPerson.credits_left,
            },
            message: 'Email found via Contact Compass.',
        });

        const compassEmailDomain = getDomainFromEmail(email);
        const needsHunterRetry =
            !hunterFound?.email ||
            hunterFound.email.toLowerCase() !== email;

        if (needsHunterRetry) {
            const hunterRetry = await findEmailWithHunterMulti({
                domainFromEmail: compassEmailDomain || undefined,
                domain: domain || compassEmailDomain || undefined,
                company: compassPerson.company_name || company || undefined,
                firstName: compassPerson.first_name || personName?.first,
                lastName: compassPerson.last_name || personName?.last,
                fullName: compassPerson.name,
                linkedinHandle: publicId || undefined,
            });

            if (hunterRetry?.email) {
                addHunterResultToMap(byEmail, hunterRetry, domain || compassEmailDomain || undefined, publicId);
            }
        }
    }

    if (hunterFound?.email) {
        addHunterResultToMap(byEmail, hunterFound, domain, publicId);
    }

    return rankCandidates([...byEmail.values()]);
}

async function applyMultipleEmailCandidates(lead: any, candidates: EmailCandidate[]) {
    const entries: LeadEmailEntry[] = [];

    for (const candidate of candidates) {
        let verification = await runDualEmailVerification(candidate.email, {
            foundBy: candidate.sources,
            compassStatus: candidate.compassStatus,
            hunterFinderStatus: candidate.hunterFinderStatus,
        });
        verification = keepCompassEmailOnRejection(verification, candidate.sources);

        if (verification.email_status === 'invalid') continue;

        entries.push(
            buildEmailEntry(
                candidate.email,
                verification,
                resolveEmailSource(candidate.sources)
            )
        );
    }

    if (entries.length === 0) {
        return {
            success: false,
            data: lead,
            message: 'All email candidates were rejected by verification.',
            email_rejected: true,
        };
    }

    const emailConflict = entries.length > 1;
    const primary = pickPrimaryEmailEntry(entries);
    primary.is_primary = true;

    const primaryCandidate = candidates.find((c) => c.email === primary.email);

    lead.email = primary.email;
    lead.contact_info = {
        ...lead.contact_info,
        ...(primaryCandidate?.contactInfo || {}),
        emails: entries,
        email_conflict: emailConflict,
        found_by: primary.found_by,
        verified_by: primary.verified_by,
        find_note: primary.find_note,
        email_status: primary.email_status,
        email_source: primary.email_source,
        verification_note: emailConflict
            ? 'Multiple different emails found. Review each candidate below.'
            : primary.verification_note,
        email_verified_at: isVerifiedEmailStatus(primary.email_status)
            ? new Date().toISOString()
            : lead.contact_info?.email_verified_at,
    };

    await lead.save();

    const message = emailConflict
        ? `Found ${entries.length} different emails from Contact Compass and Hunter.io.`
        : `${primary.find_note} ${primary.verification_note}`.trim();

    return {
        success: true,
        data: lead,
        message,
        email_rejected: false,
    };
}

async function tryDualFindCandidates(lead: any, candidates: EmailCandidate[]) {
    return applyMultipleEmailCandidates(lead, candidates);
}

export async function applyManualLeadContact(
    leadId: string,
    input: {
        email?: string | null;
        phone?: string | null;
        clear_email?: boolean;
        clear_phone?: boolean;
        remove_email?: string;
        remove_phone?: string;
        profile_url?: string;
        profileUrl?: string;
        authorUrl?: string;
        note?: string;
        credit_cost?: number | null;
        creditCost?: number | null;
    }
) {
    const hasEmailField = 'email' in input;
    const hasPhoneField = 'phone' in input;
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
    const clearEmail = input.clear_email === true || (hasEmailField && !email);
    const clearPhone = input.clear_phone === true || (hasPhoneField && !phone);
    const removeEmail = typeof input.remove_email === 'string' ? input.remove_email.trim().toLowerCase() : '';
    const removePhone = typeof input.remove_phone === 'string' ? input.remove_phone.trim() : '';
    let profileUrl = (input.profile_url || input.profileUrl || input.authorUrl)?.trim() || '';
    const note = input.note?.trim();

    if (profileUrl && !/^https?:\/\//i.test(profileUrl)) {
        profileUrl = `https://${profileUrl}`;
    }

    const isMutationAction = clearEmail || clearPhone || Boolean(removeEmail) || Boolean(removePhone);

    if (!email && !phone && !profileUrl && !isMutationAction) {
        throw new ErrorResponse('Provide at least an email, phone number, or profile link.', 400);
    }

    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new ErrorResponse('Invalid email format.', 400);
    }

    if (phone && phone.replace(/\D/g, '').length < 7) {
        throw new ErrorResponse('Invalid phone number.', 400);
    }

    const lead = await LeadPost.findById(leadId);
    if (!lead) {
        throw new ErrorResponse('Lead not found', 404);
    }

    const findNote = note || 'Manually entered by admin (no API lookup).';
    const nextContactInfo: Record<string, any> = { ...(lead.contact_info || {}) };

    if (removeEmail) {
        const remaining = Array.isArray(nextContactInfo.emails)
            ? nextContactInfo.emails.filter((e: any) => String(e?.email || '').trim().toLowerCase() !== removeEmail)
            : [];
        nextContactInfo.emails = remaining;
        if (remaining.length > 0) {
            remaining[0] = { ...remaining[0], is_primary: true };
            lead.email = remaining[0].email;
            nextContactInfo.email_conflict = remaining.length > 1;
        } else {
            lead.email = null;
            delete nextContactInfo.email;
            delete nextContactInfo.email_status;
            delete nextContactInfo.email_source;
            delete nextContactInfo.email_conflict;
            delete nextContactInfo.find_note;
            delete nextContactInfo.verification_note;
            nextContactInfo.found_by = [];
            nextContactInfo.verified_by = [];
        }
    } else if (clearEmail) {
        lead.email = null;
        nextContactInfo.emails = [];
        delete nextContactInfo.email;
        delete nextContactInfo.email_status;
        delete nextContactInfo.email_source;
        delete nextContactInfo.email_conflict;
        delete nextContactInfo.find_note;
        delete nextContactInfo.verification_note;
        nextContactInfo.found_by = [];
        nextContactInfo.verified_by = [];
    } else if (email) {
        const entry: LeadEmailEntry = {
            email,
            found_by: [],
            email_status: 'unverified',
            email_source: 'manual',
            find_note: findNote,
            verification_note: 'Not API-verified — manually pasted.',
            verified_by: [],
            is_primary: true,
        };
        lead.email = email;
        Object.assign(nextContactInfo, {
            emails: [entry],
            email_status: 'unverified',
            email_source: 'manual',
            found_by: [],
            verified_by: [],
            find_note: findNote,
            verification_note: entry.verification_note,
            email_conflict: false,
        });
    }

    if (removePhone) {
        const normRemove = removePhone.replace(/\D/g, '');
        const remainingPhones = Array.isArray(nextContactInfo.phone_numbers)
            ? nextContactInfo.phone_numbers.filter((p: any) => {
                const raw = String(p?.number || '').trim();
                const norm = raw.replace(/\D/g, '');
                return raw !== removePhone && (!normRemove || norm !== normRemove);
            })
            : [];
        nextContactInfo.phone_numbers = remainingPhones;
        if (remainingPhones.length === 0) {
            delete nextContactInfo.phone;
            delete nextContactInfo.phone_source;
        } else {
            nextContactInfo.phone = remainingPhones[0].number;
        }
    } else if (clearPhone) {
        nextContactInfo.phone_numbers = [];
        delete nextContactInfo.phone;
        delete nextContactInfo.phone_source;
    } else if (phone) {
        const phoneMerge = mergePhoneEntry(nextContactInfo, phone, 'manual');
        Object.assign(nextContactInfo, phoneMerge);
    }

    lead.contact_info = nextContactInfo;

    if (profileUrl) {
        const currentAuthor = (typeof lead.author === 'object' && lead.author) ? lead.author : {};
        lead.author = {
            ...currentAuthor,
            url: profileUrl,
        };
        lead.contact_info = {
            ...lead.contact_info,
            profile_url: profileUrl,
            ...(profileUrl.includes('linkedin.com') ? { linkedin_public_id: profileUrl } : {}),
        };
    }

    const costInput = input.credit_cost !== undefined ? input.credit_cost : input.creditCost;
    if (typeof costInput === 'number' && costInput >= 0) {
        lead.credit_cost = costInput;
    } else if (costInput === null) {
        lead.credit_cost = null;
    }

    const hasRemainingEmail = Boolean(lead.email) || (Array.isArray(lead.contact_info?.emails) && lead.contact_info.emails.length > 0);
    const hasRemainingPhone = Array.isArray(lead.contact_info?.phone_numbers) && lead.contact_info.phone_numbers.length > 0;
    lead.enrichment_status = (hasRemainingEmail || hasRemainingPhone)
        ? (lead.contact_info?.email_status === 'verified' ? 'found' : 'partial')
        : 'not_found';
    lead.enrichment_message = isMutationAction
        ? (hasRemainingEmail || hasRemainingPhone ? 'Contact details updated by admin.' : 'Contact details removed by admin.')
        : findNote;
    lead.enriched_at = new Date();
    await lead.save();

    if (!isMutationAction) {
        enqueueLeadTitling(leadId).catch((err) =>
            console.warn(`[ManualContact] Titling enqueue failed for ${leadId}:`, err?.message || err)
        );
        requestLeadIntelligence(leadId).catch((err) =>
            console.warn(`[ManualContact] Intel enqueue failed for ${leadId}:`, err?.message || err)
        );
    }

    return lead;
}

export async function verifyLeadEmailManually(leadId: string) {
    const lead = await LeadPost.findById(leadId);
    if (!lead) {
        throw new ErrorResponse('Lead not found', 404);
    }
    if (!lead.email) {
        throw new ErrorResponse('No email on this lead to verify.', 400);
    }

    lead.contact_info = {
        ...lead.contact_info,
        email_status: 'verified',
        verification_note: 'Manually verified by admin.',
        email_verified_at: new Date().toISOString(),
    };
    await lead.save();

    await LeadPost.findByIdAndUpdate(leadId, {
        enrichment_status: 'found',
        enrichment_message: 'Email manually verified by admin.',
        enriched_at: new Date(),
    });

    enqueueLeadTitling(leadId).catch((err) =>
        console.warn(`[ManualVerify] Titling enqueue failed for ${leadId}:`, err?.message || err)
    );
    requestLeadIntelligence(leadId).catch((err) =>
        console.warn(`[ManualVerify] Intel enqueue failed for ${leadId}:`, err?.message || err)
    );

    return lead;
}

async function tryApplyPhoneHit(
    lead: any,
    phone: string | null | undefined,
    phone_source: PhoneSource | undefined,
    message: string
) {
    if (!phone || leadHasPhone(lead)) return { lead, message, applied: false };

    const result = await applyContactUpdate(lead, {
        phone,
        phone_source,
        message,
    });

    return { lead: result.data, message: result.message, applied: true };
}

async function tryFreePhoneDiscovery(lead: any, profileData?: any) {
    const hit = await runFreePhoneDiscovery({
        content: lead.content,
        author: lead.author,
        profileData,
        contactInfo: lead.contact_info,
    });

    if (!hit) return { lead, lastMessage: null, applied: false };

    const applied = await tryApplyPhoneHit(lead, hit.phone, hit.source, hit.message);
    return {
        lead: applied.lead,
        lastMessage: applied.message,
        applied: applied.applied,
    };
}

async function tryLookupCompassPhone(publicId: string): Promise<string | null> {
    try {
        const person = await lookupContactCompass(publicId);
        if (!person?.phone_numbers?.length) return null;
        return pickFirstPhone(...person.phone_numbers.map((p: any) => p?.number));
    } catch (error: any) {
        if (error instanceof ErrorResponse) throw error;
        console.warn('[Enrichment] Compass phone lookup failed:', error?.message || error);
        return null;
    }
}

/**
 * Paid contact lookup order (after free website / Google Maps):
 * 1) Apollo
 * 2) ContactOut (only if Apollo finds nothing useful)
 */
async function tryPaidPhoneLookup(
    linkedinUrl: string,
    paidLookupsUsed: { count: number }
): Promise<{ phone: string | null; email: string | null; source: PhoneSource | null; contactInfo: Record<string, any> }> {
    if (!linkedinUrl?.includes('linkedin.com/in/')) {
        return { phone: null, email: null, source: null, contactInfo: {} };
    }

    if (paidLookupsUsed.count < MAX_PAID_PHONE_LOOKUPS) {
        const isApolloPaused = await isEnrichmentProviderPaused('apollo');
        if (!isApolloPaused) {
            const apollo = await findPhonesWithApollo(linkedinUrl);
            paidLookupsUsed.count += 1;
            if (apollo?.phones?.length || apollo?.emails?.length) {
                return {
                    phone: pickFirstPhone(...apollo.phones),
                    email: apollo.emails[0] || null,
                    source: 'apollo',
                    contactInfo: apollo.contactInfo,
                };
            }
        } else {
            console.log('[Enrichment] Apollo.io is paused by admin, skipping.');
        }
    }

    if (paidLookupsUsed.count < MAX_PAID_PHONE_LOOKUPS) {
        const isContactOutPaused = await isEnrichmentProviderPaused('contactout');
        if (!isContactOutPaused) {
            const contactOut = await findPhonesWithContactOut(linkedinUrl);
            paidLookupsUsed.count += 1;
            if (contactOut?.phones?.length || contactOut?.emails?.length) {
                return {
                    phone: pickFirstPhone(...contactOut.phones),
                    email: contactOut.emails[0] || null,
                    source: 'contactout',
                    contactInfo: contactOut.contactInfo,
                };
            }
        } else {
            console.log('[Enrichment] ContactOut is paused by admin, skipping.');
        }
    }

    return { phone: null, email: null, source: null, contactInfo: {} };
}

function hasVerifiedEmail(lead: any): boolean {
    return Boolean(lead.email && isVerifiedEmailStatus(lead.contact_info?.email_status));
}

function enrichmentComplete(lead: any): boolean {
    return hasVerifiedEmail(lead) || leadHasPhone(lead);
}

export const findLeadEmail = async (leadId: string, options?: { force?: boolean }) => {
    let lead = await LeadPost.findById(leadId);
    if (!lead) {
        throw new ErrorResponse('Lead not found', 404);
    }

    if (!ENRICHABLE_PLATFORMS.includes(lead.platform)) {
        throw new ErrorResponse(
            'Contact finding only supported for LinkedIn, Threads, X (Twitter), Reddit, and Manual leads',
            400
        );
    }

    if (!options?.force && hasVerifiedEmail(lead) && leadHasPhone(lead)) {
        return {
            success: true,
            data: lead,
            message: 'Lead already has verified email and phone.',
        };
    }

    const authorUrl = lead.author?.url;
    let publicId = resolveLinkedInPublicIdFromLead(lead);
    const paidLookupsUsed = { count: 0 };
    let lastMessage = 'Contact enrichment completed.';

    // Step 1 — post text (phone-first: never stop here if only email)
    const emailInContent = extractEmailFromText(lead.content);
    const phoneInContent = extractPhoneFromText(lead.content);
    if (emailInContent || phoneInContent) {
        const result = await applyContactUpdate(lead, {
            email: emailInContent,
            phone: phoneInContent,
            phone_source: phoneInContent ? 'post_text' : undefined,
            email_source: emailInContent ? 'post_text' : undefined,
            contact_info: { linkedin_public_id: publicId || undefined },
            message: phoneInContent
                ? 'Phone found in post content.'
                : 'Email found in post content.',
        });
        lead = result.data;
        lastMessage = result.message;
        if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
            return result;
        }
    }

    if (!leadHasPhone(lead)) {
        const authorPhone = extractPhoneFromText(
            [lead.author?.info, lead.author?.website].filter(Boolean).join(' ')
        );
        const authorApplied = await tryApplyPhoneHit(
            lead,
            authorPhone,
            'author_info',
            'Phone found in author profile info.'
        );
        if (authorApplied.applied) {
            lead = authorApplied.lead;
            lastMessage = authorApplied.message || lastMessage;
            if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
                return { success: true, data: lead, message: lastMessage };
            }
        }
    }

    let profileData: SocialProfileData | null = null;
    const linkedinUrl =
        lead.platform === 'linkedin' && authorUrl?.includes('linkedin.com/in/') ? authorUrl : null;
    const profileSources = getProfileContactSources(lead.platform);

    // Step 2 — platform profile (LinkedIn / Threads / X / Reddit)
    profileData = await enrichSocialProfileForLead(lead);
    if (lead.platform === 'linkedin' && profileData) {
        publicId = resolveLinkedInPublicIdFromLead(lead, profileData?.linkedin_public_id) || publicId;
    }

    if (profileData?.email || profileData?.phone) {
        const result = await applyContactUpdate(lead, {
            email: profileData.email,
            phone: profileData.phone,
            phone_source: profileData.phone ? profileSources.phone : undefined,
            email_source: profileData.email ? profileSources.email : undefined,
            contact_info: {
                name: profileData.name,
                first_name: profileData.first_name,
                last_name: profileData.last_name,
                headline: profileData.headline,
                company_name: profileData.company_name,
                linkedin_public_id: publicId || profileData.linkedin_public_id || undefined,
                company_domain: profileData.company_domain,
                city: profileData.city,
                state: profileData.state,
                country: profileData.country,
            },
            message: profileData.phone
                ? `Phone found on ${lead.platform} profile.`
                : `Email found on ${lead.platform} profile.`,
        });
        lead = result.data;
        lastMessage = result.message;
        if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
            return result;
        }
    } else if (profileData) {
        lead.contact_info = {
            ...lead.contact_info,
            name: profileData.name || lead.contact_info?.name,
            first_name: profileData.first_name,
            last_name: profileData.last_name,
            headline: profileData.headline || lead.contact_info?.headline,
            company_name: profileData.company_name || lead.contact_info?.company_name,
            linkedin_public_id: publicId || lead.contact_info?.linkedin_public_id,
            company_domain: profileData.company_domain,
            city: profileData.city || lead.contact_info?.city,
            state: profileData.state || lead.contact_info?.state,
            country: profileData.country || lead.contact_info?.country,
        };
        await lead.save();
    }

    // Step 2b — Extract company (from profile) → Website scrape → Google Maps
    // If business email + phone are already found here, store and stop.
    if (!leadHasPhone(lead) || !hasVerifiedEmail(lead)) {
        const freeDiscovery = await tryFreePhoneDiscovery(lead, profileData);
        if (freeDiscovery.applied) {
            lead = freeDiscovery.lead;
            lastMessage = freeDiscovery.lastMessage || lastMessage;
            if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
                return { success: true, data: lead, message: lastMessage };
            }
        }
    }

    // Step 2c — Deep Website & Link-in-Bio crawl (Linktree, Stan, Beacons, portfolio, author site)
    if (!lead.email || !leadHasPhone(lead)) {
        const candidateUrls = [
            lead.author?.website,
            lead.author?.url,
            lead.contact_info?.profile_url,
            profileData?.website,
            extractWebsiteFromText(lead.content),
        ].filter(Boolean) as string[];

        for (const candidateUrl of candidateUrls) {
            if (candidateUrl.includes('linkedin.com/in/')) continue;

            try {
                const crawled = await crawlWebsiteForContacts(candidateUrl);
                if (crawled && (crawled.emails.length > 0 || crawled.phones.length > 0)) {
                    const foundEmail = !lead.email && crawled.emails.length > 0 ? crawled.emails[0] : undefined;
                    const foundPhone = !leadHasPhone(lead) && crawled.phones.length > 0 ? pickFirstPhone(...crawled.phones) : undefined;

                    if (foundEmail || foundPhone) {
                        const result = await applyContactUpdate(lead, {
                            email: foundEmail,
                            email_source: foundEmail ? 'website_crawl' : undefined,
                            phone: foundPhone,
                            phone_source: foundPhone ? 'website' : undefined,
                            contact_info: {
                                website: crawled.website,
                            },
                            message: foundEmail
                                ? `Email discovered via website/link crawl (${crawled.website}).`
                                : `Phone discovered via website/link crawl (${crawled.website}).`,
                        });
                        lead = result.data;
                        lastMessage = result.message;
                        if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
                            return { success: true, data: lead, message: lastMessage };
                        }
                        break;
                    }
                }
            } catch {
                // Continue to next candidate
            }
        }
    }

    if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
        return { success: true, data: lead, message: lastMessage };
    }

    // Step 3 — Apollo, then ContactOut only if still missing email/phone
    if (linkedinUrl && (!leadHasPhone(lead) || !lead.email)) {
        const paid = await tryPaidPhoneLookup(linkedinUrl, paidLookupsUsed);
        if (paid.phone || paid.email) {
            const result = await applyContactUpdate(lead, {
                email: !lead.email ? paid.email : undefined,
                phone: !leadHasPhone(lead) ? paid.phone : undefined,
                phone_source: paid.source || undefined,
                email_source: paid.email ? (paid.source as EmailSource) : undefined,
                email_status: paid.email ? 'unverified' : undefined,
                contact_info: {
                    ...paid.contactInfo,
                    linkedin_public_id: publicId || paid.contactInfo.linkedin_public_id,
                },
                message: paid.phone
                    ? `Phone found via ${paid.source === 'apollo' ? 'Apollo' : 'ContactOut'}.`
                    : `Email found via ${paid.source === 'apollo' ? 'Apollo' : 'ContactOut'}.`,
            });
            lead = result.data;
            lastMessage = result.message;
            if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
                return { success: true, data: lead, message: lastMessage };
            }
        }
    }

    // Step 5 — Contact Compass phone lookup when email exists but phone does not
    if (!leadHasPhone(lead) && hasVerifiedEmail(lead) && publicId) {
        const compassPhone = await tryLookupCompassPhone(publicId);
        if (compassPhone) {
            const phoneResult = await tryApplyPhoneHit(
                lead,
                compassPhone,
                'contact_compass',
                'Phone found via Contact Compass.'
            );
            if (phoneResult.applied) {
                lead = phoneResult.lead;
                lastMessage = phoneResult.message || lastMessage;
            }
        }
    }

    // Step 6 — Contact Compass + Hunter.io (LinkedIn) or Hunter-only (other platforms)
    if (!hasVerifiedEmail(lead) && (publicId || profileData || lead.contact_info?.company_domain)) {
        try {
            if (publicId && lead.platform === 'linkedin') {
                const candidates = await collectDualFindCandidates({ publicId, profileData, lead });
                if (candidates.length > 0) {
                    const primaryCandidate = candidates[0];
                    const compassPhone = pickFirstPhone(
                        ...(primaryCandidate.contactInfo?.phone_numbers || []).map((p: any) => p?.number)
                    );

                    const result = await tryDualFindCandidates(lead, candidates);
                    lead = result.data;

                    if (!leadHasPhone(lead) && compassPhone) {
                        const phoneResult = await tryApplyPhoneHit(
                            lead,
                            compassPhone,
                            'contact_compass',
                            'Phone found via Contact Compass.'
                        );
                        lead = phoneResult.lead;
                    }

                    if (result?.success) {
                        return {
                            ...result,
                            message: leadHasPhone(lead) && result.message
                                ? `${result.message} Phone included.`
                                : result.message,
                        };
                    }
                    lastMessage = result.message || lastMessage;
                }
            } else {
                const hunterResult = await tryHunterEmailDiscovery(lead, profileData);
                if (hunterResult.applied) {
                    lead = hunterResult.lead;
                    lastMessage = hunterResult.message || lastMessage;
                    if (hasVerifiedEmail(lead) && leadHasPhone(lead)) {
                        return { success: true, data: lead, message: lastMessage };
                    }
                }
            }
        } catch (error) {
            if (error instanceof ErrorResponse) throw error;
            console.error('[Enrichment] Email discovery failed:', error);
        }
    }

    // Step 7 — pattern guess (email last resort)
    if (!hasVerifiedEmail(lead)) {
        const domain = profileData?.company_domain || lead.contact_info?.company_domain;
        const personName = parsePersonName(
            profileData?.name || lead.contact_info?.name || lead.author?.name
        );

        if (domain && personName) {
            const guessed = pickBestGuessedEmail(
                guessWorkEmails(personName.first, personName.last, domain)
            );

            if (guessed) {
                await lead.save();
                return applyContactUpdate(lead, {
                    email: guessed,
                    email_source: 'pattern_guess',
                    contact_info: {
                        company_domain: domain,
                    },
                    message: `Guessed work email from name + ${domain}.`,
                });
            }
        }
    }

    if (enrichmentComplete(lead)) {
        await lead.save();
        return {
            success: true,
            data: lead,
            message: leadHasPhone(lead)
                ? `${lastMessage} Phone on file.`
                : lastMessage,
        };
    }

    if (profileData || publicId || lead.platform !== 'linkedin') {
        await lead.save();
        return {
            success: false,
            data: lead,
            message: enrichmentComplete(lead)
                ? lastMessage
                : 'Profile enriched but no contact found across all sources.',
        };
    }

    throw new ErrorResponse('Could not enrich author profile for contact lookup', 400);
};
