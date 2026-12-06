import { NavLink } from 'react-router-dom';
import { NavIcon, type NavIconName } from '../ui/Icons';

const navigationItems: Array<{ icon: NavIconName; label: string; to: string }> = [
  { icon: 'home', label: 'Home', to: '/' },
  { icon: 'calendar', label: 'Calendar', to: '/calendar' },
  { icon: 'analytics', label: 'Analytics', to: '/analytics' },
  { icon: 'payouts', label: 'Payouts', to: '/payouts' },
  { icon: 'more', label: 'More', to: '/more' },
];

export function BottomNav() {
  return (
    <nav aria-label="Primary" className="bottom-nav">
      {navigationItems.map((item) => (
        <NavLink
          className={({ isActive }) => (isActive ? 'bottom-nav__link is-active' : 'bottom-nav__link')}
          end
          key={item.to}
          to={item.to}
        >
          {({ isActive }) => (
            <>
              <NavIcon filled={isActive} name={item.icon} />
              <span>{item.label}</span>
            </>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
