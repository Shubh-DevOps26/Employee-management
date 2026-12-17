
def deployEnvironment(String namespace, String hostPort) {

    withEnv([
        "TARGET_NS=${namespace}",
        "HOST_PORT=${hostPort}"
    ]) {

        sh '''
            #!/bin/bash
            set -euo pipefail

            echo "Deploying application to $TARGET_NS"

            # 1. Create namespace
            kubectl create namespace "$TARGET_NS" \
              --dry-run=client -o yaml | kubectl apply -f -

            # 2. Database configuration
            if [ "$TARGET_NS" = "prod" ]; then

                echo "Preparing PROD MySQL"

                kubectl apply -f k8s/configmap-prod.yml
                kubectl apply -f k8s/secret-prod.yml

                sed "s|__NAMESPACE__|$TARGET_NS|g" \
                  k8s/pvc.yml | kubectl apply -f -

                kubectl apply -f k8s/mysql-prod.yml

            else

                echo "Preparing dedicated MySQL for $TARGET_NS"

                for file in configmap.yml secret.yml pvc.yml
                do
                    sed "s|__NAMESPACE__|$TARGET_NS|g" \
                      "k8s/$file" | kubectl apply -f -
                done

                sed "s|__NAMESPACE__|$TARGET_NS|g" \
                  k8s/mysql.yml | kubectl apply -f -

            fi

            # 3. Wait for MySQL
            kubectl rollout status deployment/mysql \
              -n "$TARGET_NS" --timeout=300s

            kubectl get svc mysql-service -n "$TARGET_NS"

            # 4. Create application Service if missing
            if ! kubectl get svc "$SERVICE_NAME" \
                -n "$TARGET_NS" >/dev/null 2>&1
            then
                sed "s|__NAMESPACE__|$TARGET_NS|g" \
                  k8s/service.yml | kubectl apply -f -
            fi

            # 5. Detect active Blue-Green color
            ACTIVE_COLOR=$(kubectl get svc "$SERVICE_NAME" \
                -n "$TARGET_NS" \
                -o jsonpath='{.spec.selector.version}' 2>/dev/null || true)

            if [ "$ACTIVE_COLOR" = "blue" ]; then
                NEW_COLOR="green"
            else
                NEW_COLOR="blue"
            fi

            echo "Active color: ${ACTIVE_COLOR:-none}"
            echo "New color: $NEW_COLOR"

            # 6. Deploy new application version
            sed -e "s|__NAMESPACE__|$TARGET_NS|g" \
                -e "s|__COLOR__|$NEW_COLOR|g" \
                -e "s|__IMAGE__|${DOCKER_IMAGE}:${IMAGE_TAG}|g" \
                k8s/templates/deployment.tpl.yml | kubectl apply -f -

            # 7. Wait for application rollout
            kubectl rollout status \
                deployment/employee-app-${NEW_COLOR} \
                -n "$TARGET_NS" --timeout=300s

            # 8. Get new Pod IP
            POD_IP=$(kubectl get pods \
                -n "$TARGET_NS" \
                -l app=employee-app,version="$NEW_COLOR" \
                -o jsonpath='{.items[0].status.podIP}')

            if [ -z "$POD_IP" ]; then
                echo "New application Pod IP not found"
                exit 1
            fi

            # 9. Smoke test before switching traffic
            kubectl run smoke-${TARGET_NS}-${BUILD_NUMBER} \
                --rm -i --restart=Never \
                --image=busybox:1.36 \
                -n "$TARGET_NS" -- \
                wget -q -T 10 -O /dev/null \
                "http://${POD_IP}:3000/login"

            echo "Smoke test successful"

            # 10. Switch traffic to new color
            kubectl patch svc "$SERVICE_NAME" \
                -n "$TARGET_NS" \
                -p '{"spec":{"selector":{"app":"employee-app","version":"'"$NEW_COLOR"'"}}}'

            echo "Traffic switched to $NEW_COLOR"

            # 11. Verify resources
            kubectl get endpoints "$SERVICE_NAME" -n "$TARGET_NS"
            kubectl get deployments -n "$TARGET_NS"
            kubectl get pods -n "$TARGET_NS"

            # 12. Manage port-forward using PID file
            PID_FILE="/tmp/${TARGET_NS}-port-forward.pid"

            if [ -f "$PID_FILE" ]; then
                OLD_PID=$(cat "$PID_FILE")
                kill "$OLD_PID" 2>/dev/null || true
                rm -f "$PID_FILE"
            fi

            JENKINS_NODE_COOKIE=dontKillMe \
            nohup kubectl port-forward \
                --address 0.0.0.0 \
                -n "$TARGET_NS" \
                svc/"$SERVICE_NAME" \
                "${HOST_PORT}:80" \
                > "/tmp/${TARGET_NS}-port-forward.log" 2>&1 \
                < /dev/null &

            echo $! > "$PID_FILE"

            sleep 5

            # 13. Check local access
            curl -sS -o /dev/null \
                -w "HTTP Status: %{http_code}\\n" \
                "http://localhost:${HOST_PORT}/login"

            echo "$TARGET_NS deployment completed successfully"
        '''
    }
}


pipeline {

    agent any

    environment {
        DOCKER_IMAGE = 'shubhdevo/employee-management'
        IMAGE_TAG = "${BUILD_NUMBER}"
        DOCKER_CRED_ID = 'docker-hub-credentials'
        APP_NAME = 'employee-app'
        SERVICE_NAME = 'employee-app-service'
    }

    stages {

        // 1. CHECKOUT
        stage('Checkout Code') {
            steps {
                git branch: 'master',
                    url: 'https://github.com/Shubh-DevOps26/Employee-management.git'
            }
        }

        // 2. BUILD DOCKER IMAGE
        stage('Build Docker Image') {
            steps {
                sh '''
                    echo "Building Docker Image"

                    docker build \
                      -t ${DOCKER_IMAGE}:${IMAGE_TAG} .
                '''
            }
        }

        // 3. PUSH TO DOCKER HUB
        stage('Push to Docker Hub') {
            steps {
                withCredentials([
                    usernamePassword(
                        credentialsId: "${DOCKER_CRED_ID}",
                        usernameVariable: 'DOCKER_USER',
                        passwordVariable: 'DOCKER_PASS'
                    )
                ]) {
                    sh '''
                        set +x

                        echo "$DOCKER_PASS" | docker login \
                            -u "$DOCKER_USER" --password-stdin

                        docker push ${DOCKER_IMAGE}:${IMAGE_TAG}

                        docker logout
                    '''
                }
            }
        }

        // 4. DEPLOY DEV
        stage('Deploy DEV - Blue Green') {
            steps {
                script {
                    deployEnvironment('dev', '3001')
                }
            }
        }

        // 5. DEPLOY TEST
        stage('Deploy TEST - Blue Green') {
            steps {
                script {
                    deployEnvironment('test', '3002')
                }
            }
        }

        // 6. MANUAL APPROVAL
        stage('Manual Approval for PROD') {
            steps {
                script {
                    def approval = input(
                        message: 'DEV and TEST successful. Approve PROD deployment?',
                        parameters: [
                            string(
                                name: 'APPROVAL',
                                defaultValue: '',
                                description: 'Type OK to deploy PROD'
                            )
                        ]
                    )

                    if (approval.trim().toUpperCase() != 'OK') {
                        error('Production deployment rejected!')
                    }
                }
            }
        }

        // 7. DEPLOY PROD
        stage('Deploy PROD - Blue Green') {
            steps {
                script {
                    deployEnvironment('prod', '3003')
                }
            }
        }
	  // 8. DEPLOY KUBERNETES INGRESS
        stage('Deploy Kubernetes Ingress') {
            steps {
                sh '''
                    echo "Applying Kubernetes Ingress"

                    kubectl apply -f k8s/ingress.yml

                    echo "Verifying Ingress resources"

                    kubectl get ingress -A
                '''
            }
        }
        // 8. FINAL VERIFICATION
        stage('Final Verification') {
            steps {
                sh '''
                    echo "===== DEV ====="
                    kubectl get all -n dev

                    echo "===== TEST ====="
                    kubectl get all -n test

                    echo "===== PROD ====="
                    kubectl get all -n prod

                    echo "===== ALL SERVICES ====="
                    kubectl get svc -A

                    echo "===== ALL NAMESPACES ====="
                    kubectl get namespaces
                '''
            }
        }
    }

    post {

        success {
            echo 'DEV, TEST and PROD deployments completed successfully!'
        }

        failure {
            echo 'Pipeline failed. Check Jenkins Console Output.'
        }

        always {
            sh 'docker logout || true'
        }
    }
}
