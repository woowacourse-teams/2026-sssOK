require 'yaml'
require 'open3'
require 'tempfile'

flow = YAML.load_file(File.join(__dir__, '../workflows/prod-single.yml'))
raise unless (flow['on'] || flow[true]).keys == ['workflow_dispatch']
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
