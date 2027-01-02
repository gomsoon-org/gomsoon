export function PermissionList({ permissions }: { permissions?: string[] }) {
  if (!permissions || permissions.length === 0) return null;
  return (
    <ul className="market-perm-list">
      {permissions.map((perm) => (
        <li key={perm} className="market-perm-pill">
          {perm}
        </li>
      ))}
    </ul>
  );
}
