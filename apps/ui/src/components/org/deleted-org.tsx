import { ObIcon } from "../onboarding/ob";

/**
 * Where deleting an organization lands -- the next organization, or Welcome after the last one --
 * says it happened. Without it, Welcome offered to create the same organization at the same, now
 * free, address, which read as if the delete had not happened.
 */
export function DeletedOrgNotice({ slug }: { slug: string }) {
  return (
    <div className="ob-notice" role="status">
      <ObIcon name="done" />
      <p>Organization {slug} was deleted.</p>
    </div>
  );
}
