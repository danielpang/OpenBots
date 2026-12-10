import { isAdmin, type WebExtensions } from '@openbots/web/extensions';
import { carryInvite } from './api.js';
import { appSignInPage } from './app-sign-in/page.js';
import { resumeAppSignIn } from './app-sign-in/request.js';
import { AuditLog } from './audit-log.js';
import { BillingSettings } from './billing.js';
import { MembersSettings } from './members.js';
import { Onboarding } from './onboarding.js';
import { OrganizationSettings } from './organization-settings.js';
import { OrganizationSwitcher } from './switcher.js';

// What the managed web app adds to the core app (plan 21.5): the switcher,
// onboarding (create an organization, or join through an invite), the
// organization's settings and billing, an invite carried through a GitHub or Google
// sign-up, and signing the iOS and Mac apps in through the browser. Model providers at both levels are the core's
// Settings > Models, which shows "Organization" and "Yours" here.

export const managedWeb: WebExtensions = {
  SidebarHeader: OrganizationSwitcher,
  Onboarding,
  beforeSocialSignIn: (invite) => carryInvite(invite),
  appSignIn: appSignInPage,
  resumeAfterSignIn: () => resumeAppSignIn(),
  settingsTabs: [
    {
      section: 'organization',
      label: 'Organization',
      visible: () => true,
      Component: OrganizationSettings,
    },
    {
      section: 'members',
      label: 'Members',
      visible: (me) => isAdmin(me.role),
      Component: MembersSettings,
    },
    {
      // Everyone: members see their own usage and set their own limit.
      section: 'billing',
      label: 'Billing',
      visible: () => true,
      Component: BillingSettings,
    },
    {
      section: 'audit',
      label: 'Audit log',
      visible: (me) => isAdmin(me.role),
      Component: AuditLog,
    },
  ],
};
