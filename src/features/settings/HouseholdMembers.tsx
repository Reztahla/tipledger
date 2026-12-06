import type { HouseholdMember } from '../../db/settings';

type HouseholdMembersProps = {
  members: HouseholdMember[];
};

function initials(displayName: string): string {
  const letters = displayName.trim().split(/\s+/).slice(0, 2).map((part) => part[0] ?? '').join('');
  return letters.toUpperCase() || '?';
}

export function HouseholdMembers({ members }: HouseholdMembersProps) {
  return (
    <section aria-labelledby="household-members-heading" className="settings-section household-members">
      <h2 id="household-members-heading">Household members</h2>
      <ul aria-label="Household member list">
        {members.map((member) => (
          <li key={member.userId}>
            <span aria-hidden="true" className="avatar">{initials(member.displayName)}</span>
            <span className="member-name">{member.displayName}</span>
            <span className="member-role">{member.role}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
