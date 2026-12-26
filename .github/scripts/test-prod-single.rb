require 'yaml'
require 'open3'
require 'tempfile'

flow = YAML.load_file(File.join(__dir__, '../workflows/prod-single.yml'))
events = flow['on'] || flow[true]
raise unless events.keys.sort == %w[push workflow_dispatch]
raise unless events['push'] == {'branches' => ['deploy']}
raise unless events.dig('workflow_dispatch', 'inputs', 'mode', 'options') == %w[verify finalize]
publish = flow['jobs']['publish']
raise unless publish['if'].include?("github.event_name == 'push' && !github.event.deleted")
raise unless publish['if'].include?("inputs.revision == github.sha && inputs.mode == 'verify'")
raise if flow.to_s.include?('PROD_SINGLE_ROLLOUT')
[publish, flow['jobs']['request-verification']].each do |job|
  modes = job['steps'].map { |step| step.dig('env', 'MODE') }.compact
  raise unless modes == ["${{ github.event_name == 'push' && 'rollout' || 'verify' }}"]
end
raise unless flow['jobs']['publish']['if'].include?('refs/heads/deploy')
flow['jobs'].each_value do |job|
  job['steps'].each { |s| raise if s['run'] && !system('bash', '-n', '-c', s['run']) }
end
script = flow['jobs']['request-verification']['steps'].last.fetch('run')
Tempfile.create('summary') do |file|
  env = {'GITHUB_STEP_SUMMARY'=>file.path, 'DIGEST'=>'sha256:'+'b'*64,
         'GITHUB_SHA'=>'a'*40, 'INSTANCE_ID'=>'i-'+'1'*17}
  mock = <<~SH
    aws() {
      [[ "$*" == "ssm send-command --instance-ids $INSTANCE_ID --document-name ssssok-deploy-backend-prod --parameters Digest=$DIGEST,Revision=$GITHUB_SHA,Mode=$MODE --timeout-seconds 120 --query Command.CommandId --output text" ]] || return 1
      echo 11111111-1111-1111-1111-111111111111
    }
  SH
  [{'MODE'=>'verify'}, {'MODE'=>'rollout'}, {'MODE'=>'activate'},
   {'DIGEST'=>'latest'}, {'INSTANCE_ID'=>'*'}, {'GITHUB_SHA'=>'main'}].each_with_index do |args, i|
    _, _, status = Open3.capture3(env.merge('MODE'=>'verify').merge(args), 'bash', '-c', mock + script)
    raise args.inspect unless status.success? == (i < 2)
  end
end
puts 'Workflow and six SSM request cases passed'

jobs = flow.fetch('jobs')
raise if File.exist?(File.join(__dir__, '../workflows/deploy-prod.yml'))
raise if jobs['publish']['if'].include?('finalize')
raise unless jobs['confirm']['needs'] == 'request-verification'
raise unless jobs['confirm']['if'].include?("github.event_name == 'push' && needs.request-verification.result == 'success'")
raise unless jobs['confirm']['if'].include?("vars.PROD_CONFIRMED_SHA == github.sha")
raise if jobs['confirm']['if'].include?("inputs.mode == 'verify'")
raise unless jobs['tag']['needs'] == 'confirm' && jobs['tag']['if'].include?("needs.confirm.result == 'success'")
raise unless jobs.select { |_, job| job.dig('permissions', 'contents') == 'write' }.keys == ['tag']

check = File.read(File.join(__dir__, 'confirm-prod.sh')).sub('{1..65}', '{1..5}')
mock = <<~'SH'
  sleep() { :; }
  curl() {
    case "$*" in
      *"/health?"*)
        [[ "$CASE" != down ]] || return 22
        echo '{"status":"UP"}'
        ;;
      *"/version?"*)
        sha="$GITHUB_SHA"
        if [[ "$CASE" == stale || ( "$CASE" == interrupted && "$*" == *"probe=3" ) ]]; then
          sha=old
        fi
        printf '{"gitSha":"%s"}\n' "$sha"
        ;;
      *) return 1 ;;
    esac
  }
SH
%w[healthy stale down interrupted].each do |scenario|
  env = {'GITHUB_SHA'=>'c'*40, 'GITHUB_RUN_ID'=>'10', 'GITHUB_RUN_ATTEMPT'=>'1', 'CASE'=>scenario}
  _, _, status = Open3.capture3(env, 'bash', '-c', mock + check)
  raise scenario unless status.success? == (scenario == 'healthy')
end
puts 'Release dependencies and four live response cases passed'
