import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import rehypeSlug from 'rehype-slug'

// rehype-slug gives every heading a GitHub-style id ("## Command line: the
// genstudio CLI" -> #command-line-the-genstudio-cli), so a page can link to its
// own sections with [text](#id). Those links must not open a new window like
// external ones do, and must not change the URL: scroll the heading into view
// instead. The lookup stays inside this rendered block, because the edit
// preview can hold a second copy of the same ids.
function scrollToHeading(event, href) {
  const id = decodeURIComponent(href.slice(1))
  const root = event.currentTarget.closest('.wiki-markdown')
  const target = id && root?.querySelector(`#${CSS.escape(id)}`)
  if (!target) return
  event.preventDefault()
  target.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

const COMPONENTS = {
  // eslint-disable-next-line no-unused-vars -- `node` must not reach the DOM.
  a: ({ node, href, ...props }) => (
    href?.startsWith('#')
      ? <a {...props} href={href} onClick={event => scrollToHeading(event, href)} />
      : <a {...props} href={href} target="_blank" rel="noreferrer" />
  ),
  img: ({ alt, ...props }) => (
    <figure className="wiki-figure">
      <img {...props} alt={alt || ''} loading="lazy" />
      {alt ? <figcaption>{alt}</figcaption> : null}
    </figure>
  ),
  video: (props) => (
    <video {...props} controls className="wiki-video" />
  )
}

export default function MarkdownContent({ content }) {
  return (
    <div className="wiki-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, rehypeSlug]}
        components={COMPONENTS}
      >
        {content || ''}
      </ReactMarkdown>
    </div>
  )
}
