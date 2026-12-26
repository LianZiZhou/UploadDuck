import { describe, expect, it } from 'vitest'
import { helpText, parseCommandLine, UsageError } from '../../src/cli/arguments.ts'

const parse = (line: string) => parseCommandLine(line.split(' ').filter(Boolean)) as { command: string; args: string[]; options: Record<string, unknown> }

describe('parseCommandLine', () => {
  it.each<[string, string, string[], Record<string, unknown>]>([
    // From the documentation of the original.
    ['--list sftp://user@example.net/~/', 'list', ['sftp://user@example.net/~/'], {}],
    ['--username AK --list s3:/', 'list', ['s3:/'], { username: 'AK' }],
    ['--list -L s3:/', 'longlist', ['s3:/'], {}],
    ['-L s3:/', 'longlist', ['s3:/'], {}],
    ['--synchronize --existing overwrite ftp:/name/ folder/', 'synchronize', ['ftp:/name/', 'folder/'], { existing: 'overwrite' }],
    ['--upload ftps://host/sandbox/x x -existing overwrite', 'upload', ['ftps://host/sandbox/x', 'x'], { existing: 'overwrite' }],
    ['--quiet --retry --existing skip --region DFW --upload rackspace://c/ a.tar', 'upload', ['rackspace://c/', 'a.tar'], { quiet: true, retry: 1, existing: 'skip', region: 'DFW' }],
    ['--user anonymous --verbose --download s3:/profiles/Wasabi* ~/Downloads/', 'download', ['s3:/profiles/Wasabi*', '~/Downloads/'], { username: 'anonymous', verbose: true }],
    ['--edit sftp://h/f --application /bin/ed', 'edit', ['sftp://h/f'], { application: '/bin/ed' }],
    ['--download onedrive:/V/f ~/Downloads/ --vault /V/', 'download', ['onedrive:/V/f', '~/Downloads/'], { vault: '/V/' }],
    // Values and their absence.
    ['--retry 3 --list s3:/', 'list', ['s3:/'], { retry: 3 }],
    ['-r --list s3:/', 'list', ['s3:/'], { retry: 1 }],
    ['-r5 --list s3:/', 'list', ['s3:/'], { retry: 5 }],
    ['--parallel --list s3:/', 'list', ['s3:/'], { parallel: 0 }],
    ['--parallel 4 --throttle 1000 --list s3:/', 'list', ['s3:/'], { parallel: 4, throttle: 1000 }],
    ['--list=s3:/', 'list', ['s3:/'], {}],
    ['--password=-x- --list s3:/', 'list', ['s3:/'], { password: '-x-' }],
    ['-qyv --list s3:/', 'list', ['s3:/'], { quiet: true, assumeyes: true, verbose: true }],
    ['-e RENAMEEXISTING --upload s3:/b/ f', 'upload', ['s3:/b/', 'f'], { existing: 'rename-existing' }],
    ['--upload s3:/b/ -- -file', 'upload', ['s3:/b/', '-file'], {}],
  ])('%s', (line, command, args, options) => {
    expect(parse(line)).toMatchObject({ command, args, options })
  })

  it.each([
    ['', 'Choose a command'], ['--list', 'Missing argument'], ['--list a b', 'Too many arguments'], ['--upload s3:/b/', 'Missing argument'], ['--copy s3:/a', 'Missing argument'],
    ['--list --delete s3:/', 'cannot be combined'], ['--nonsense', 'Unknown option --nonsense'], ['--pas x --list s3:/', 'ambiguous'], ['--quiet=yes --list s3:/', 'takes no value'],
    ['--throttle fast --list s3:/', 'whole number'], ['--throttle 0 --list s3:/', 'whole number'], ['--retry=-1 --list s3:/', 'whole number'],
    ['--existing nonsense --upload s3:/ f', 'Unknown action "nonsense"'], ['--existing mirror --upload s3:/ f', 'Unknown action'], ['--existing resume --synchronize s3:/ f', 'Unknown action'],
    ['--password a --password-stdin --list s3:/', 'cannot be combined'], ['--username', 'argument missing'],
  ])('refuses %j', (line, message) => {
    expect(() => parse(line)).toThrow(UsageError)
    expect(() => parse(line)).toThrow(message)
  })

  it('never repeats a password in an error', () => {
    for (const line of ['--password secret --nonsense', '--password secret', '-psecret -z', '--password --secret']) {
      try { parse(line); expect.unreachable() } catch (e) { expect((e as Error).message.replaceAll('--secret', '')).not.toContain('secret') }
    }
  })

  it('prefers help and version', () => {
    expect(parse('--help')).toEqual({ command: 'help' })
    expect(parse('-V --list')).toEqual({ command: 'version' })
  })
})

it('describes every option', () => {
  const text = helpText([['sftp://<hostname>/<path>', 'SFTP']], '/support')
  for (const word of ['--list', '--longlist', '--download', '--upload', '--synchronize', '--copy', '--move', '--delete', '--mkdir', '--touch', '--edit', '--purge', '--retry', '--verbose', '--nokeychain', '--quiet',
    '--throttle', '--username', '--password', '--identity', '--profile', '--vault', '--region', '--parallel', '--existing', '--application', '--assumeyes', '--version', '/support', 'UDUCK_PASSWORD', 'sftp://<hostname>/<path>']) {
    expect(text).toContain(word)
  }
})
