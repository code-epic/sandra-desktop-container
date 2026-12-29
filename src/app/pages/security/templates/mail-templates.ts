export interface TemplateData {
  user: string;
  cargo: string;
  date: string;
  reference?: string;
}

export const MAIL_TEMPLATES: { [key: string]: (data: TemplateData) => string } = {
  'PUNTO_CUENTA': (data) => `
    <div class="sandra-template pc-template" style="font-family: 'Segoe UI', Arial, sans-serif; width: 100%; background: #ffffff; color: #0f172a; box-sizing: border-box;">
      <table style="width: 100%; border-collapse: collapse; border: 1.5px solid #334155;">
        <!-- CABECERA CENTRADA -->
        <tr>
          <td colspan="3" style="padding: 18px 20px 14px; text-align: center; border-bottom: 1.5px solid #334155; background: #ffffff;">
            <img src="assets/sandra.png" alt="Escudo Institucional" style="width: 48px; height: 48px; object-fit: contain; display: block; margin: 0 auto 8px;" />
            <div style="display: inline-block; border: 1.5px solid #334155; padding: 3px 18px; font-size: 11px; font-weight: 800; letter-spacing: 0.8px; background: #f8fafc; margin-bottom: 8px;">
              N° PC-${new Date().getFullYear()}-001
            </div>
            <div style="font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #475569;">
              NOMBRE DE LA INSTITUCIÓN / DESPACHO SUPERIOR
            </div>
            <div style="font-size: 20px; font-weight: 900; letter-spacing: 2px; color: #0f172a; margin-top: 4px;">
              PUNTO DE CUENTA
            </div>
          </td>
        </tr>
        <!-- METADATOS: PRESENTANTE, FECHA, PÁGINA -->
        <tr style="background: #f8fafc; font-size: 12px;">
          <td style="border-top: 1px solid #cbd5e1; border-bottom: 1.5px solid #334155; border-right: 1px solid #cbd5e1; padding: 8px 12px; width: 48%;">
            <strong>PRESENTADO POR:</strong> ${data.user} (${data.cargo})
          </td>
          <td style="border-top: 1px solid #cbd5e1; border-bottom: 1.5px solid #334155; border-right: 1px solid #cbd5e1; padding: 8px 12px; text-align: center; width: 30%;">
            <strong>FECHA:</strong> ${data.date}
          </td>
          <td style="border-top: 1px solid #cbd5e1; border-bottom: 1.5px solid #334155; padding: 8px 12px; text-align: center; width: 22%;">
            <strong>PÁGINA:</strong> 1 de 1
          </td>
        </tr>
        <!-- ASUNTO -->
        <tr>
          <td colspan="3" style="background: #f1f5f9; border-bottom: 1px solid #cbd5e1; padding: 7px 14px; font-size: 11.5px; font-weight: 800; letter-spacing: 0.8px; color: #1e293b;">
            ASUNTO
          </td>
        </tr>
        <tr>
          <td colspan="3" style="border-bottom: 1.5px solid #334155; padding: 12px 14px; font-size: 13.5px; line-height: 1.55; text-align: justify;">
            Solicitud de aprobación para [indicar el objeto concreto del punto de cuenta].
          </td>
        </tr>
        <!-- ARGUMENTACIÓN -->
        <tr>
          <td colspan="3" style="background: #f1f5f9; border-bottom: 1px solid #cbd5e1; padding: 7px 14px; font-size: 11.5px; font-weight: 800; letter-spacing: 0.8px; color: #1e293b;">
            ARGUMENTACIÓN
          </td>
        </tr>
        <tr>
          <td colspan="3" style="border-bottom: 1.5px solid #334155; padding: 14px; font-size: 13.5px; line-height: 1.65; text-align: justify;">
            <p style="margin: 0 0 10px;">Exponga de manera precisa los antecedentes, justificación técnica o administrativa, impacto y requerimientos asociados a la propuesta.</p>
            <p style="margin: 0;">Se eleva a consideración de la autoridad competente para su evaluación y decisión.</p>
          </td>
        </tr>
        <!-- COMENTARIOS -->
        <tr>
          <td colspan="3" style="background: #f1f5f9; border-bottom: 1px solid #cbd5e1; padding: 7px 14px; font-size: 11.5px; font-weight: 800; letter-spacing: 0.8px; color: #1e293b;">
            COMENTARIOS
          </td>
        </tr>
        <tr>
          <td colspan="3" style="border-bottom: 1.5px solid #334155; padding: 12px 14px; font-size: 13px; line-height: 1.5; color: #334155; text-align: justify;">
            Observaciones o consideraciones adicionales del despacho revisor.
          </td>
        </tr>
        <!-- DECISIÓN -->
        <tr>
          <td colspan="3" style="background: #f1f5f9; border-bottom: 1px solid #cbd5e1; padding: 7px 14px; font-size: 11.5px; font-weight: 800; letter-spacing: 0.8px; color: #1e293b;">
            DECISIÓN
          </td>
        </tr>
        <tr>
          <td colspan="3" style="padding: 12px 14px 16px;">
            <table style="width: 100%; border-collapse: collapse; text-align: center; font-size: 11.5px; font-weight: 700;">
              <tr>
                <td style="border: 1px solid #64748b; padding: 9px 4px; width: 20%;">☐ APROBADO</td>
                <td style="border: 1px solid #64748b; padding: 9px 4px; width: 20%;">☐ NEGADO</td>
                <td style="border: 1px solid #64748b; padding: 9px 4px; width: 20%;">☐ VISTO</td>
                <td style="border: 1px solid #64748b; padding: 9px 4px; width: 20%;">☐ DIFERIDO</td>
                <td style="border: 1px solid #64748b; padding: 9px 4px; width: 20%;">☐ OTRO</td>
              </tr>
            </table>
            <table style="width: 100%; border-collapse: collapse; margin-top: 26px; font-size: 12px;">
              <tr>
                <td style="width: 50%; text-align: center; padding-top: 24px;">
                  <div style="border-top: 1px solid #475569; width: 76%; margin: 0 auto; padding-top: 5px;">
                    <strong>${data.user}</strong><br />
                    <span style="color: #64748b;">${data.cargo}</span>
                  </div>
                </td>
                <td style="width: 50%; text-align: center; padding-top: 24px;">
                  <div style="border-top: 1px solid #475569; width: 76%; margin: 0 auto; padding-top: 5px;">
                    <strong>AUTORIDAD QUE DECIDE</strong><br />
                    <span style="color: #64748b;">Firma y Sello</span>
                  </div>
                </td>
              </tr>
            </table>
          </td>
        </tr>
      </table>
    </div>
  `,

  'MEMO': (data) => `
    <div class="sandra-template memo-template" style="font-family: 'Segoe UI', Arial, sans-serif; width: 100%; max-width: 800px; margin: 0 auto; padding: 32px 38px; color: #1e293b; line-height: 1.6; background: #ffffff; border: 1px solid #cbd5e1; box-sizing: border-box;">
      <div style="text-align: center; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 18px;">
        <img src="assets/sandra.png" alt="Membrete" style="width: 38px; height: 38px; object-fit: contain; margin-bottom: 4px;" />
        <div style="font-size: 12px; font-weight: 700; color: #475569; letter-spacing: 0.8px;">NOMBRE DE LA INSTITUCIÓN / DIRECCIÓN GENERAL</div>
        <h2 style="margin: 4px 0 0; font-size: 19px; letter-spacing: 2px; color: #0f172a;">MEMORÁNDUM</h2>
        <div style="font-size: 12px; font-weight: 700; color: #334155; margin-top: 4px;">N° MEM-${new Date().getFullYear()}-____</div>
      </div>

      <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 13px;">
        <tr>
          <td style="padding: 6px 8px; width: 110px; font-weight: 800; border-bottom: 1px solid #e2e8f0;">PARA:</td>
          <td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;">[Nombre y Cargo del Destinatario]</td>
        </tr>
        <tr>
          <td style="padding: 6px 8px; font-weight: 800; border-bottom: 1px solid #e2e8f0;">DE:</td>
          <td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;">${data.user} — ${data.cargo}</td>
        </tr>
        <tr>
          <td style="padding: 6px 8px; font-weight: 800; border-bottom: 1px solid #e2e8f0;">FECHA:</td>
          <td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;">${data.date}</td>
        </tr>
        <tr>
          <td style="padding: 6px 8px; font-weight: 800; border-bottom: 1px solid #e2e8f0;">ASUNTO:</td>
          <td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;"><strong>[Asunto concreto de la comunicación interna]</strong></td>
        </tr>
      </table>

      <p style="text-align: justify; margin: 0 0 12px;">
        Me dirijo a usted en la oportunidad de informarle sobre [exposición clara del requerimiento, instrucción o novedad administrativa].
      </p>
      <p style="text-align: justify; margin: 0 0 24px;">
        Agradezco su gentil atención y el seguimiento correspondiente dentro de los lapsos establecidos.
      </p>

      <div style="text-align: center; margin-top: 36px;">
        <div style="display: inline-block; border-top: 1px solid #334155; padding: 6px 32px 0;">
          <strong>${data.user}</strong><br />
          <span style="font-size: 12px; color: #475569;">${data.cargo}</span>
        </div>
      </div>
    </div>
  `,

  'RADIOGRAMA': (data) => `
    <div class="sandra-template radio-template" style="font-family: 'Courier New', Courier, monospace; background: #f8fafc; padding: 26px 30px; border: 2px solid #334155; color: #0f172a; width: 100%; max-width: 800px; margin: 0 auto; box-sizing: border-box;">
      <div style="text-align: center; border-bottom: 2px dashed #334155; padding-bottom: 10px; margin-bottom: 14px;">
        <div style="font-size: 12px; font-weight: 700;">SISTEMA DE COMUNICACIONES SEGURAS · SANDRA</div>
        <h2 style="margin: 4px 0; font-size: 18px; letter-spacing: 2px;">RADIOGRAMA OFICIAL</h2>
        <div style="font-size: 12px;">N° RAD-${new Date().getFullYear()}-001 · PRIORIDAD: <strong>URGENTE</strong></div>
      </div>
      <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 14px;">
        <tr><td style="padding: 4px 0; width: 130px;"><strong>DE:</strong></td><td>${data.user} (${data.cargo})</td></tr>
        <tr><td style="padding: 4px 0;"><strong>PARA:</strong></td><td>[Unidad / Estación Destinataria]</td></tr>
        <tr><td style="padding: 4px 0;"><strong>FECHA / HORA:</strong></td><td>${data.date}</td></tr>
      </table>
      <div style="border-top: 1px solid #334155; border-bottom: 1px solid #334155; padding: 14px 0; margin-bottom: 16px; text-align: justify; line-height: 1.55;">
        <strong>TEXTO:</strong> PUNTO. SIRVASE PROCEDER DE INMEDIATO CON LAS INSTRUCCIONES IMPARTIDAS EN REFERENCIA AL PRESENTE DESPACHO. PUNTO. ACUSE RECIBO POR ESTA MISMA VIA. FIN DE TRANSMISION.
      </div>
      <div style="display: flex; justify-content: space-between; font-size: 12px;">
        <span>OPERADOR: ${data.user}</span>
        <span>ACUSE: [ &nbsp; ] RECIBIDO</span>
      </div>
    </div>
  `,

  'COMUNICADO': (data) => `
    <div class="sandra-template comunicado-template" style="font-family: 'Segoe UI', Arial, sans-serif; padding: 38px 44px; border: 6px double #0f766e; width: 100%; max-width: 820px; margin: 0 auto; background: #ffffff; color: #0f172a; box-sizing: border-box;">
      <div style="text-align: center; margin-bottom: 20px;">
        <img src="assets/sandra.png" alt="Logo" style="width: 46px; height: 46px; object-fit: contain; margin-bottom: 6px;" />
        <div style="font-size: 12px; font-weight: 700; color: #0f766e; letter-spacing: 1px; text-transform: uppercase;">INSTITUCIÓN / DIRECCIÓN DE COMUNICACIONES</div>
        <h2 style="margin: 6px 0 4px; font-size: 21px; letter-spacing: 1.5px; color: #0f172a;">COMUNICADO OFICIAL</h2>
        <div style="font-size: 12px; color: #475569; font-weight: 700;">N° COM-${new Date().getFullYear()}-001 · ${data.date}</div>
      </div>
      <p style="text-align: justify; font-size: 14px; line-height: 1.7; margin: 0 0 14px;">
        Se hace del conocimiento público y de todo el personal adscrito a esta institución que, a partir de la presente fecha, entran en vigencia las disposiciones correspondientes a [describir el alcance del comunicado].
      </p>
      <p style="text-align: justify; font-size: 14px; line-height: 1.7; margin: 0 0 28px;">
        Exhortamos a todas las dependencias a dar estricto cumplimiento a lo aquí establecido y canalizar cualquier consulta a través de los canales oficiales autorizados.
      </p>
      <div style="text-align: center; margin-top: 32px;">
        <div style="display: inline-block; border-top: 1.5px solid #0f766e; padding: 8px 40px 0;">
          <strong>${data.user}</strong><br />
          <span style="font-size: 12px; color: #475569;">${data.cargo}</span>
        </div>
      </div>
    </div>
  `,

  'REUNION': (data) => `
    <div class="sandra-template acta-template" style="font-family: 'Segoe UI', Arial, sans-serif; width: 100%; max-width: 820px; margin: 0 auto; padding: 30px 36px; border: 1px solid #cbd5e1; background: #ffffff; color: #0f172a; box-sizing: border-box;">
      <div style="text-align: center; border-bottom: 2px solid #1e293b; padding-bottom: 10px; margin-bottom: 16px;">
        <div style="font-size: 12px; font-weight: 700; color: #475569;">REGISTRO DE GESTIÓN INSTITUCIONAL</div>
        <h2 style="margin: 4px 0; font-size: 19px;">ACTA DE REUNIÓN</h2>
        <div style="font-size: 12px; color: #334155;">Acta N° ACT-${new Date().getFullYear()}-001 · Fecha: ${data.date}</div>
      </div>
      <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 16px;">
        <tr><td style="border: 1px solid #cbd5e1; padding: 7px 10px; width: 28%;"><strong>CONVOCA:</strong></td><td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${data.user} (${data.cargo})</td></tr>
        <tr><td style="border: 1px solid #cbd5e1; padding: 7px 10px;"><strong>PARTICIPANTES:</strong></td><td style="border: 1px solid #cbd5e1; padding: 7px 10px;">[Listado de asistentes]</td></tr>
        <tr><td style="border: 1px solid #cbd5e1; padding: 7px 10px;"><strong>AGENDA:</strong></td><td style="border: 1px solid #cbd5e1; padding: 7px 10px;">[Puntos tratados]</td></tr>
      </table>
      <h4 style="margin: 0 0 6px; font-size: 13px; text-transform: uppercase;">Acuerdos y Compromisos</h4>
      <table style="width: 100%; border-collapse: collapse; font-size: 12.5px;">
        <tr style="background: #f1f5f9;">
          <th style="border: 1px solid #cbd5e1; padding: 7px; text-align: left;">Acuerdo</th>
          <th style="border: 1px solid #cbd5e1; padding: 7px; text-align: left; width: 26%;">Responsable</th>
          <th style="border: 1px solid #cbd5e1; padding: 7px; text-align: center; width: 18%;">Fecha Límite</th>
        </tr>
        <tr>
          <td style="border: 1px solid #cbd5e1; padding: 7px;">[Descripción del compromiso]</td>
          <td style="border: 1px solid #cbd5e1; padding: 7px;">[Responsable]</td>
          <td style="border: 1px solid #cbd5e1; padding: 7px; text-align: center;">${data.date}</td>
        </tr>
      </table>
    </div>
  `,

  'CAMPAÑA': (data) => `
    <div class="sandra-template plan-template" style="font-family: 'Segoe UI', Arial, sans-serif; width: 100%; max-width: 820px; margin: 0 auto; padding: 30px 36px; border: 1.5px solid #1d4ed8; background: #ffffff; color: #0f172a; box-sizing: border-box;">
      <div style="text-align: center; border-bottom: 2px solid #1d4ed8; padding-bottom: 10px; margin-bottom: 16px;">
        <div style="font-size: 12px; font-weight: 700; color: #1d4ed8;">DIRECCIÓN DE OPERACIONES Y DESPLIEGUE</div>
        <h2 style="margin: 4px 0; font-size: 19px;">PLAN DE CAMPAÑA / OPERATIVO</h2>
        <div style="font-size: 12px; color: #334155;">Responsable: ${data.user} (${data.cargo}) · Fecha: ${data.date}</div>
      </div>
      <p style="text-align: justify; font-size: 13.5px; line-height: 1.6;"><strong>1. Objetivo General:</strong> [Definir meta estratégica y alcance].</p>
      <p style="text-align: justify; font-size: 13.5px; line-height: 1.6;"><strong>2. Fases de Ejecución:</strong> [Detallar etapas, recursos asignados e indicadores de cumplimiento].</p>
      <p style="text-align: justify; font-size: 13.5px; line-height: 1.6;"><strong>3. Contingencias y Seguridad:</strong> [Medidas de control y protocolo de escalamiento].</p>
    </div>
  `
};
