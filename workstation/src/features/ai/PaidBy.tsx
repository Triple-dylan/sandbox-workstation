import { aiProvider, readOwnRuntime } from '../../../shared/aiProviders.ts';
import { useWorkspace } from '../../app/workspace.tsx';

/**
 * On a reply written on someone's own AI: whose it was, so a shared space shows who paid for each
 * answer ("Sam's Anthropic · claude-opus-5-5"). Nothing on replies paid by the site.
 */
export function PaidBy({ runtime }: { runtime: string | null | undefined }) {
  const { s } = useWorkspace();
  const own = readOwnRuntime(runtime);
  if (!own) return null;
  const provider = aiProvider(own.provider)?.label ?? own.provider;
  const whose =
    own.owner === 'person'
      ? own.ownerId === s.me.id
        ? 'Your'
        : `${s.users.find((u) => u.id === own.ownerId)?.name ?? 'Its owner'}'s`
      : `${s.spaces.find((x) => x.id === own.ownerId)?.name ?? 'The workspace'}'s`;
  return (
    <span
      className="tag"
      title={`Written with ${provider} ${own.model}, paid by ${whose.toLowerCase() === 'your' ? 'you' : whose.replace(/'s$/, '')}`}
    >
      {whose} {provider} · {own.model}
    </span>
  );
}
